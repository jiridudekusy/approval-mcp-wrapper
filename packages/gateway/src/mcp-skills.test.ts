import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ClientTokenId, UpstreamId } from '@approval-mcp/contracts';
import type { McpSkill } from '@approval-mcp/upstream';
import {
  gatewaySkillUri,
  parseGatewaySkillUri,
  McpSkillGateway,
} from './mcp-skills.js';

const alice = 'alice' as ClientTokenId;
const bob = 'bob' as ClientTokenId;
const first = 'first-upstream' as UpstreamId;
const second = 'second-upstream' as UpstreamId;
const uri = 'skill://mail/SKILL.md';
const content =
  '---\nname: mail\ndescription: Read mail\n---\nSee references/guide.md\n';
const reference = 'Read mail with search_messages.\n';
const digest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;
const skill: McpSkill = {
  uri,
  frontmatter: {
    name: 'mail',
    description: 'Read mail',
    'allowed-tools': 'search_messages',
  },
  resources: [
    { uri, digest: digest(content), size: Buffer.byteLength(content) },
    {
      uri: 'skill://mail/references/guide.md',
      digest: digest(reference),
      size: Buffer.byteLength(reference),
    },
  ],
};
function fixture() {
  let visible = true;
  const upstreams = {
    listSkills: vi.fn(async () => ({ skills: [skill] })),
    getSkill: vi.fn(async (_id: UpstreamId, input: string) => {
      if (input !== uri) throw new Error('not found');
      return { skill };
    }),
    readResource: vi.fn(async ({ uri: input }: { uri: string }) => ({
      contents: [
        {
          uri: input,
          text: input === uri ? content : reference,
          mimeType: 'text/markdown',
        },
      ],
    })),
  };
  const gateway = new McpSkillGateway(upstreams, (token) =>
    !visible || token !== alice
      ? []
      : [first, second].map((upstreamId) => ({
          upstreamId,
          upstreamToolName: 'read',
          name: `${upstreamId}__read`,
          inputSchema: {},
        })),
  );
  return {
    gateway,
    upstreams,
    hide: () => {
      visible = false;
    },
  };
}

describe('MCP skills forwarding', () => {
  it('namespaces identical upstream URIs while preserving names, relative files and digests', async () => {
    const { gateway } = fixture();
    const page = await gateway.list(alice);
    const next = await gateway.list(alice, page.nextCursor);
    expect(page.skills[0]?.uri).not.toBe(next.skills[0]?.uri);
    expect(page.skills[0]?.frontmatter).toEqual(skill.frontmatter);
    const main = gatewaySkillUri(first, uri);
    const linked = new URL('references/guide.md', main).href;
    expect(parseGatewaySkillUri(linked)).toEqual({
      upstreamId: first,
      uri: 'skill://mail/references/guide.md',
    });
    expect((await gateway.read(alice, main)).contents[0]).toMatchObject({
      uri: main,
      text: content,
    });
    expect((await gateway.read(alice, linked)).contents[0]).toMatchObject({
      text: reference,
    });
    expect((await gateway.get(alice, main)).skill.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uri: main, digest: digest(content) }),
      ]),
    );
  });

  it('loads unlisted skills by URI but never offers a generic upstream resource proxy', async () => {
    const { gateway, upstreams } = fixture();
    upstreams.listSkills.mockResolvedValue({ skills: [] });
    const main = gatewaySkillUri(first, uri);
    expect((await gateway.get(alice, main)).skill.uri).toBe(main);
    await expect(
      gateway.read(alice, gatewaySkillUri(first, 'skill://mail/secret.txt')),
    ).rejects.toThrow('manifest');
    expect(upstreams.readResource).not.toHaveBeenCalled();
  });

  it('checks current profile visibility on every read/get and isolates pagination cursors', async () => {
    const { gateway, upstreams, hide } = fixture();
    const page = await gateway.list(alice);
    const main = gatewaySkillUri(first, uri);
    await expect(gateway.get(bob, main)).rejects.toThrow('not found');
    await expect(gateway.list(bob, page.nextCursor)).rejects.toThrow();
    hide();
    await expect(gateway.read(alice, main)).rejects.toThrow('not found');
    expect(upstreams.readResource).not.toHaveBeenCalled();
  });

  it('rejects tampered bytes, escaped manifests, duplicate entries and forged gateway URIs', async () => {
    const { gateway, upstreams } = fixture();
    const main = gatewaySkillUri(first, uri);
    upstreams.readResource.mockResolvedValue({
      contents: [{ uri, text: 'tampered', mimeType: 'text/markdown' }],
    });
    await expect(gateway.read(alice, main)).rejects.toThrow('integrity');
    upstreams.getSkill.mockResolvedValue({
      skill: {
        ...skill,
        resources: [
          { uri: 'skill://another/secret', digest: digest(''), size: 0 },
        ],
      },
    });
    await expect(gateway.get(alice, main)).rejects.toThrow('manifest');
    upstreams.getSkill.mockResolvedValue({
      skill: {
        ...skill,
        resources: [skill.resources[0], skill.resources[0]],
      } as McpSkill,
    });
    await expect(gateway.get(alice, main)).rejects.toThrow('manifest');
    expect(() =>
      parseGatewaySkillUri(main.replace('/mail/', '/forged/')),
    ).toThrow();
    expect(() =>
      parseGatewaySkillUri(main + '?url=https://evil.test'),
    ).toThrow();
  });

  it('supports dynamic manifests without inventing digests or activating allowed-tools', async () => {
    const { gateway, upstreams } = fixture();
    upstreams.getSkill.mockResolvedValue({
      skill: { ...skill, resources: 'dynamic' },
    });
    const result = await gateway.get(alice, gatewaySkillUri(first, uri));
    expect(result.skill.resources).toBe('dynamic');
    expect(result.skill.frontmatter['allowed-tools']).toBe('search_messages');
    expect(result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
  });
});
