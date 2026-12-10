import { createHash } from 'node:crypto';
import type { ClientTokenId, UpstreamId } from '@approval-mcp/contracts';
import { skillSchema, type McpSkill } from '@approval-mcp/upstream';
import type { PublicTool } from './catalog.js';
import { z } from 'zod';

export interface SkillUpstreams {
  listSkills(
    id: UpstreamId,
    cursor?: string,
  ): Promise<{ skills: readonly McpSkill[]; nextCursor?: string | undefined }>;
  getSkill(id: UpstreamId, uri: string): Promise<{ skill: McpSkill }>;
  readResource(input: {
    upstreamId: UpstreamId;
    uri: string;
    timeoutMs?: number;
  }): Promise<unknown>;
}

function parseUri(uri: string): URL {
  const parsed = new URL(uri);
  if (
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password ||
    parsed.href !== uri
  )
    throw new Error('Unsupported skill URI');
  if (!parsed.pathname.startsWith('/'))
    throw new Error('Skill URI must be hierarchical');
  return parsed;
}

/** Preserve relative references and frontmatter names; never rewrite skill bytes or hashes. */
export function gatewaySkillUri(upstreamId: UpstreamId, uri: string): string {
  const source = parseUri(uri);
  const origin = `${source.protocol}//${source.host}`;
  return `skill://approval/${Buffer.from(upstreamId).toString('base64url')}/${Buffer.from(origin).toString('base64url')}/${source.host || '_'}${source.pathname}`;
}

export function parseGatewaySkillUri(uri: string): {
  upstreamId: UpstreamId;
  uri: string;
} {
  const source = parseUri(uri);
  const [empty, id, origin, authority, ...path] = source.pathname.split('/');
  if (
    source.protocol !== 'skill:' ||
    source.host !== 'approval' ||
    empty !== '' ||
    !id ||
    !origin ||
    !authority ||
    path.length === 0
  )
    throw new Error('Invalid gateway skill URI');
  const upstreamId = Buffer.from(id, 'base64url').toString(
    'utf8',
  ) as UpstreamId;
  const original = `${Buffer.from(origin, 'base64url').toString('utf8')}/${path.join('/')}`;
  if (gatewaySkillUri(upstreamId, original) !== uri)
    throw new Error('Non-canonical gateway skill URI');
  return { upstreamId, uri: original };
}

const contentSchema = z
  .object({
    uri: z.string(),
    mimeType: z.string().optional(),
    text: z.string().optional(),
    blob: z.string().optional(),
  })
  .passthrough();

export class McpSkillGateway {
  constructor(
    private readonly upstreams: SkillUpstreams,
    private readonly catalogFor: (
      token: ClientTokenId,
    ) => readonly PublicTool[] | Promise<readonly PublicTool[]>,
  ) {}

  async #allowed(token: ClientTokenId, id: UpstreamId) {
    if (!(await this.catalogFor(token)).some((tool) => tool.upstreamId === id))
      throw new Error('Skill not found');
  }

  #validate(value: McpSkill): McpSkill {
    const skill = skillSchema.parse(value);
    const root = parseUri(skill.uri);
    if (!root.pathname.endsWith('/SKILL.md'))
      throw new Error('Invalid skill root');
    const directory = skill.uri.slice(0, -'SKILL.md'.length);
    const path = `${root.host}${root.pathname}`.split('/');
    if (decodeURIComponent(path.at(-2) ?? '') !== skill.frontmatter.name)
      throw new Error('Skill name does not match its directory');
    if (skill.resources !== 'dynamic') {
      const unique = new Set<string>();
      let total = 0;
      for (const resource of skill.resources) {
        parseUri(resource.uri);
        if (!resource.uri.startsWith(directory) || unique.has(resource.uri))
          throw new Error('Invalid skill manifest');
        unique.add(resource.uri);
        total += resource.size;
      }
      if (!unique.has(skill.uri) || total > 16 * 1024 * 1024)
        throw new Error('Invalid skill manifest');
    }
    return skill;
  }

  #public(
    id: UpstreamId,
    value: McpSkill,
    tools: readonly PublicTool[],
  ): McpSkill {
    const skill = this.#validate(value);
    return {
      ...skill,
      uri: gatewaySkillUri(id, skill.uri),
      resources:
        skill.resources === 'dynamic'
          ? 'dynamic'
          : skill.resources.map((file) => ({
              ...file,
              uri: gatewaySkillUri(id, file.uri),
            })),
      _meta: {
        ...skill._meta,
        'approval-mcp/upstreamId': id,
        'approval-mcp/toolNames': Object.fromEntries(
          tools
            .filter((tool) => tool.upstreamId === id)
            .map((tool) => [tool.upstreamToolName, tool.name]),
        ),
      },
    };
  }

  async list(token: ClientTokenId, cursor?: string) {
    // Page one upstream at a time; the continuation binds to the current token/catalog.
    const tools = await this.catalogFor(token);
    const ids = [...new Set(tools.map((tool) => tool.upstreamId))].sort();
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([token, ids]))
      .digest('hex');
    const position =
      cursor === undefined
        ? { index: 0, cursor: undefined as string | undefined }
        : z
            .object({
              fingerprint: z.literal(fingerprint),
              index: z.number().int().nonnegative(),
              cursor: z.string().optional(),
            })
            .parse(
              JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
            );
    const id = ids[position.index];
    if (id === undefined) {
      if (cursor !== undefined) throw new Error('Invalid skills cursor');
      return {
        resultType: 'complete',
        skills: [],
        ttlMs: 0,
        cacheScope: 'private',
      };
    }
    const result = await this.upstreams.listSkills(id, position.cursor);
    const next =
      result.nextCursor === undefined ? position.index + 1 : position.index;
    return {
      resultType: 'complete',
      skills: result.skills.map((skill) => this.#public(id, skill, tools)),
      ttlMs: 0,
      cacheScope: 'private',
      ...(next >= ids.length
        ? {}
        : {
            nextCursor: Buffer.from(
              JSON.stringify({
                fingerprint,
                index: next,
                ...(result.nextCursor === undefined
                  ? {}
                  : { cursor: result.nextCursor }),
              }),
            ).toString('base64url'),
          }),
    };
  }

  async get(token: ClientTokenId, publicUri: string) {
    const source = parseGatewaySkillUri(publicUri);
    await this.#allowed(token, source.upstreamId);
    const result = await this.upstreams.getSkill(source.upstreamId, source.uri);
    if (result.skill.uri !== source.uri)
      throw new Error('Upstream returned another skill');
    return {
      resultType: 'complete',
      skill: this.#public(
        source.upstreamId,
        result.skill,
        await this.catalogFor(token),
      ),
      ttlMs: 0,
      cacheScope: 'private',
    };
  }

  async read(token: ClientTokenId, publicUri: string) {
    const source = parseGatewaySkillUri(publicUri);
    await this.#allowed(token, source.upstreamId);
    // Discover the enclosing skill even when it was not enumerated. Never expose a
    // generic upstream resource proxy: a readable file must belong to a skill.
    const url = parseUri(source.uri);
    let directory = new URL('.', url);
    let skill: McpSkill | undefined;
    for (let depth = 0; depth < 16; depth += 1) {
      try {
        const candidate = new URL('SKILL.md', directory).href;
        const result = await this.upstreams.getSkill(
          source.upstreamId,
          candidate,
        );
        if (result.skill.uri !== candidate)
          throw new Error('Upstream returned another skill');
        skill = this.#validate(result.skill);
        break;
      } catch {
        const parent = new URL('..', directory);
        if (parent.href === directory.href) break;
        directory = parent;
      }
    }
    if (skill === undefined) throw new Error('Skill resource not found');
    const expected =
      skill.resources === 'dynamic'
        ? undefined
        : skill.resources.find((file) => file.uri === source.uri);
    if (skill.resources !== 'dynamic' && expected === undefined)
      throw new Error('Resource not present in the skill manifest');
    const result = z
      .object({ contents: z.array(contentSchema).length(1) })
      .parse(
        await this.upstreams.readResource({
          upstreamId: source.upstreamId,
          uri: source.uri,
          timeoutMs: 30_000,
        }),
      );
    const content = result.contents[0]!;
    if (
      content.uri !== source.uri ||
      (content.text === undefined) === (content.blob === undefined)
    )
      throw new Error('Invalid skill resource content');
    const bytes =
      content.text === undefined
        ? Buffer.from(content.blob!, 'base64')
        : Buffer.from(content.text, 'utf8');
    if (
      bytes.length > 16 * 1024 * 1024 ||
      (expected !== undefined &&
        (bytes.length !== expected.size ||
          `sha256:${createHash('sha256').update(bytes).digest('hex')}` !==
            expected.digest))
    ) {
      throw new Error(
        'Skill resource integrity check failed; refresh the skill manifest',
      );
    }
    const mapped =
      content.text === undefined
        ? { ...content, uri: publicUri, blob: content.blob! }
        : { ...content, uri: publicUri, text: content.text };
    return { contents: [mapped], ttlMs: 0, cacheScope: 'private' as const };
  }
}
