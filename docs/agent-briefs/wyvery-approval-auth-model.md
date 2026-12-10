# Zadání pro agenta: model autentikace, autorizace a šifrování Approval MCP

## Účel zadání

Seznam se s bezpečnostním modelem Approval MCP jako s referencí pro další
návrh Wyvery. Nejde zatím o pokyn přepsat Wyvery ani bez rozmyslu převzít
celou implementaci. Nejdřív vysvětli současnou architekturu, najdi odpovídající
části ve Wyvery a navrhni, co má smysl převzít.

Součástí zadání je také [look & feel a grafický manuál](../design/look-and-feel.md)
s [vizuálním přehledem komponent](../design/approval-ui-reference.html)
a exportovanými design tokeny. Při návrhu Wyvery sjednoť vzhled a chování
podle těchto podkladů; nevymýšlej samostatný konkurenční vizuální styl.

Zdroj pravdy: repozitář
[jiridudekusy/approval-mcp-wrapper](https://github.com/jiridudekusy/approval-mcp-wrapper),
ověřený stav `e3460ec7dfb9e6ca63a6f735e21bedd2f77b387a`, 11. listopadu 2026.
Rozlišuj níže popsané **existující chování Approval MCP** od svého případného
**návrhu pro Wyvery**. Neuváděj návrh jako hotovou bezpečnostní ochranu.

## 1. Základní princip: agent nevolá citlivou službu přímo

Approval MCP je aplikační gateway pro MCP nástroje, nikoli obecná síťová proxy.

```text
AI agent / MCP klient
        │ vlastní klientská identita, nikoli upstream credential
        ▼
Approval MCP ──► katalog pro daného agenta ──► autorizační rozhodnutí
        │                                      │
        │                            allow / deny / čekat na člověka
        │                                      ↕
        │                            přihlášený uživatel ve webovém GUI
        ▼
upstream MCP server ──► e-mail, kalendář, WhatsApp, další služba
```

Gateway drží připojení a credentials upstreamů. Agent dostává pouze svůj
přístup ke gateway a katalog nástrojů, které smí vidět. Povolené volání
gateway předá správnému upstreamu; upstream credential agentovi nevrací.

To odděluje dvě různá oprávnění: „smím se přihlásit ke gateway“ a „smím
provést tuto konkrétní operaci v této službě“.

**Omezení:** vše jde přes gateway jen tehdy, pokud agent nemá jinou cestu.
Approval MCP samo neblokuje obecný HTTP provoz, shell, místní soubory,
Docker API ani přímé připojení ke službě s jinými credentials. Síťovou a
procesní izolaci musí zajistit prostředí, ve kterém agent běží.

## 2. Tři odlišné bezpečnostní roviny

| Rovina | Co dokazuje nebo dovoluje | Co automaticky nedovoluje |
| --- | --- | --- |
| Přihlášení člověka | Administrátorskou relaci ve webovém GUI po ověření passkey. | Nevydává agentovi neomezený přístup ke službám. |
| Přihlášení MCP klienta | Identitu konkrétního agenta a jeho přiřazený profil. | Neschvaluje automaticky citlivá volání. |
| Odemčení úložiště | Zpřístupní serveru klíč a umožní spustit aplikační runtime. | Není univerzálním schválením všech agentů a operací. |

Nesměšuj je do jednoho tokenu ani do tvrzení „passkey autorizovala všechno“.

### Člověk a administrační GUI

- Uživatel se ověřuje přes WebAuthn/passkey. Server ověřuje podpis,
  jednorázovou výzvu, požadované ověření uživatele a očekávaný origin/RP ID.
  Soukromý klíč passkey se neposílá aplikaci.
- Po přihlášení dostane prohlížeč administrační session cookie. Session je
  odvolatelná a má konečnou platnost; výchozí platnost je 12 hodin.
- Cookie je HttpOnly a SameSite=Strict; v HTTPS nasazení také Secure.
  Měnící administrační požadavky vyžadují platnou session a CSRF token.
- Běžné rozhodnutí o čekajícím tool callu dnes používá tuto session a CSRF,
  **nikoli nový passkey prompt při každém kliknutí**. Naproti tomu potvrzení
  OAuth consentu a deklarativní změny upstreamů vyžaduje nové ověření passkey.
- Existují obnovovací kódy pro přihlášení. Nezaměňuj je za samostatný
  recovery klíč šifrovaného úložiště.

Administrátorská session nesmí být zpřístupněna agentovi jako běžný MCP token.

### MCP klient a OAuth

Preferovaný interaktivní tok je Authorization Code s PKCE/S256:

1. MCP klient kontaktuje `/mcp` a získá OAuth discovery/challenge.
2. Zaregistruje veřejného OAuth klienta a zahájí autorizaci.
3. Otevře se prohlížeč na stabilním veřejném originu Approval MCP.
4. Člověk zkontroluje klienta a callback, pojmenuje agenta, vybere profil
   a dobu přístupu a potvrdí consent passkey.
5. Klient vymění autorizační kód spolu s PKCE verifierem za tokeny.
6. Následné MCP požadavky posílá s krátkodobým Bearer access tokenem.

OAuth tedy neznamená „bez tokenů“; odstraňuje ruční předávání dlouhodobého
tokenu. Uživatelem zadaný název klienta není ověřená identita aplikace.
V tomto toku není Device Flow.

Access token má nejvýše 15 minut a nepřežije celkovou schválenou platnost
grantu. Pro delší přístup se používají rotující refresh tokeny. Reuse
tolerance je 30 minut od prvního použití refresh tokenu, nikoli klouzavé
okno. Souběžní klienti dostávají aktuální kanonickou dvojici tokenů.
Tolerance neprodlužuje consent, neobchází odvolání a má bezpečnostní cenu:
odcizený již použitý refresh token může být v tomto okně také použitelný.

Tokeny jsou vázané na klienta, issuer/resource a schválený grant. Samotná
zdrojová IP klienta není jeho identitou. Změna URL serveru na jiný origin
je ale jiná situace a může vyžadovat novou autorizaci. Veřejný browser origin
pro passkey může být odlišný od výslovně nakonfigurovaného MCP originu.

Aktuální implementace navíc váže OAuth grant na profil, jeho verzi a
přiřazení. Změna profilu nebo přiřazení může zneplatnit grant a vynutit
novou autorizaci. To je konkrétní chování Approval MCP, ne obecná vlastnost OAuth.

Alternativou jsou ručně generované agentní tokeny `amcp_…`. Jejich tajná
část se ukáže jednou; server ukládá solený scrypt verifier, nikoli čitelný
token. Token lze přejmenovat, přegenerovat nebo agenta zrušit. OAuth tokeny
se ověřují vlastní cestou; nepovažuj je za zaměnitelné s ručním tokenem.

## 3. Autorizace probíhá na serveru pro každé volání

Základní model tvoří agent, profil, upstream, nástroj a případné podmínky.

- Agent může mít přiřazené profily; bez přiřazení používá výchozí profil.
- Uvnitř profilu má pravidlo konkrétního nástroje přednost před výchozím
  pravidlem celého upstreamu. Mezi vybranými pravidly aktivních profilů má
  přednost `deny`, pak `require_approval`, pak `allow`.
- Nenakonfigurovaný nástroj není běžnému agentovi dostupný. Katalog se
  filtruje podle identity a při volání se dostupnost ověřuje znovu.
  Nestačí tedy schovat tlačítko nebo důvěřovat dříve načtenému seznamu.
- Veřejné názvy nástrojů obsahují alias upstreamu, například
  `work_mail__send_email`. Dvě poštovní služby tak mají odlišné identity
  i credentials a lze jim dát různé profily.
- Vedle profilů existují i historické přímé policies; při zkoumání kódu
  neignoruj jejich vliv na skutečný katalog a rozhodnutí.
- Ani odpovídající dřívější grant nepřebije aplikovatelný explicitní zákaz
  nebo nedostupnost nástroje.

Agent může přes `approval_mcp__inspect_tool` zjistit aktuální rozhodnutí
pro zamýšlené argumenty a příslušné timeouty. Je to informace v daném
okamžiku, ne rezervace oprávnění a ne samotné schválení operace.

## 4. Lidské schválení je samostatný stavový proces

U `require_approval` gateway nevykoná požadovanou operaci před rozhodnutím.
Uloží žádost, zobrazí ji člověku a původní MCP volání čeká na výsledek.

Člověk musí vidět skutečný podklad: identitu agenta, upstream, nástroj,
příjemce či jiný cíl a konkrétní obsah nebo změnu. Prezentační pluginy
doplňují čitelné názvy a normalizovaný kontext pro scope. Původní argumenty
zůstávají dostupné jako technický detail. Nedohledaná jména či události se
nesmějí nahradit smyšleným „ověřeným“ údajem.

Rozhodnutí je vázané na žádost a hash konkrétních argumentů; nelze schválit
jednu operaci a následně pod toto rozhodnutí podstrčit jiný payload.
Výsledek může být povolení jednou, zamítnutí s důvodem nebo opakovaně
použitelný grant podle podporovaného rozsahu.

Grant nese identitu agenta, upstreamu a nástroje, případné predikáty/scopes,
verzi normalizace, expiraci a možnost odvolání. Podle typu může být navíc
svázán s request hashem nebo konkrétním call ID. Varianta „celý nástroj na
hodinu“ neomezuje argumenty, ale stále není globálním přístupem ke všem
službám a nepřebíjí zákazy. Neomezený permanentní tool-wide grant UI nenabízí.

Čekání na schválení a běh upstream nástroje mají **dva samostatné timeouty**
v profilech. Oba mají výchozí hodnotu 60 sekund; mezi aktivními profily se
bere nejdelší hodnota. Zamítnutí, vypršení nebo přerušení se nesmí změnit
na automatické povolení. Po restartu se čekající tool call sám neprovede.
Stávající transport používá čekající `tools/call`, nikoli MCP Tasks.

Audituje se přijetí, vyhodnocení politiky, schvalování a výsledek spuštění.
Citlivá pole se redigují, ale nepředpokládej, že se automaticky pozná každý
možný secret uvnitř libovolných argumentů. Agent standardně čte vlastní
historii. Čtení napříč agenty a další management nástroje vyžadují zvláštní
management oprávnění i odpovídající pravidlo profilu. Žádný self MCP tool
nedává agentovi možnost sám sobě schválit operaci nebo upravit profil.

## 5. Co přesně znamená šifrované úložiště

Server používá náhodný 256bitový master key. Konfigurační snapshot/journal,
historie volání a její indexy jsou šifrované na disku. Storage codec odvozuje
oddělený klíč přes HKDF-SHA-256 a používá AES-256-GCM s čerstvými nonce;
autentizovaný kontext zahrnuje identitu vaultu a cestu souboru. Credentials
upstreamů a Web Push mají vlastní šifrované obálky. Nepoužívej jedno
neoddělené šifrování nebo jednu nonce pro všechny účely.

Existují dva režimy startu:

1. **Klíč v environmentu:** server se automaticky odemkne. Zachovává to
   kompatibilitu starších instalací, ale člověk nemusí být přítomen při startu.
2. **Bez environment klíče:** server nabídne pouze odemykací UI a omezené
   endpointy. Aplikační runtime se spustí až po odemčení passkey nebo
   samostatným recovery klíčem úložiště.

V passkey režimu poskytne WebAuthn PRF klíčový materiál pro rozbalení master
key v prohlížeči. Není to heslo ani pouhý úspěšný login. PRF musí skutečně
podporovat kombinace prohlížeče a poskytovatele passkey. Master key je
uložený v šifrovaných wrapping slotech; recovery secret umožňuje nezávislé
obnovení. PRF výstup a recovery secret se neposílají serveru. **Rozbalený
master key se ale po ověření odešle serveru přes HTTPS**, aby mohl dál
obsluhovat úlohy bez otevřeného prohlížeče.

Proto to **není end-to-end ani zero-knowledge šifrování vůči běžícímu
serveru nebo TLS terminátoru**. Odemčený server pracuje s klíči i daty
v paměti. Zavření prohlížeče ho nezamkne; aktuálně se znovu zamkne až
restartem bez environment klíče.

Ve stavu locked vrací liveness 200, readiness 503, MCP a OAuth discovery
503 `storage_locked` a běžná aplikační API 423. Nezaměňuj dočasně zamčený
server za neplatné OAuth přihlášení a nemaž klientovi kvůli tomu tokeny.

Migrace starších dat vyžaduje původní master key, zálohu celého volume a
jediného writera. Původní plaintext se po ověření odstraní z aktivního
layoutu; to není bezpečné smazání starých diskových bloků nebo záloh.

### Výjimky, které nesmějí z dokumentace zmizet

- Názvy souborů, velikosti, některá veřejná metadata passkey a existence
  dat nejsou šifrováním skryté.
- Ve volume je také veřejný spustitelný kód pluginů. Není to tajné úložiště.
- Notifikace „odemkni server“ musejí fungovat i před odemčením. Proto může
  `storage-unlock-push.json` obsahovat mimo hlavní vault VAPID a doručovací
  materiál s právy 0600, ale ne master key, upstream tokeny či historii.
  Přísný režim může tuto funkci vypnout přes
  `APPROVAL_MCP_UNLOCK_NOTIFICATIONS=false`.

## 6. Notifikace a pluginy nejsou autorizační autorita

Push obsahuje obecné upozornění, ID a odkaz, ne argumenty nástroje nebo
text zprávy. Kliknutí otevře detail v aplikaci; doručení push není
autentikace ani schválení. Správa zařízení umožňuje registraci, test a
odebrání. Přijetí push providerem nezaručuje zobrazení v operačním systému.

Pluginy se přidávají z uživatelem vybraných veřejných GitHub repozitářů,
po náhledu přesné revize a výslovném potvrzení důvěry. Nemají pevný katalog
a uchovávají se v persistentním volume. Jejich kód běží uvnitř serveru:
**plugin není bezpečnostní sandbox**. Připnutí commitu není podpis autora
ani ochrana paměti před nedůvěryhodným pluginem.

## 7. Co tento model neochrání

Nezaměňuj šifrování disku s izolací před vlastníkem běžícího procesu.
Agent, který ovládá Docker daemon, může změnit image, číst environment,
připojovat volume, spouštět procesy uvnitř kontejneru nebo změnit kód před
dalším odemčením. Může mít také cestu k paměti a klíčům odemčeného runtime.
Neprivilegovaný uživatel uvnitř kontejneru tuto autoritu nad daemonem neodstraní.

Model předpokládá důvěryhodnou gateway, administrační prohlížeč, správce
runtime a instalované pluginy. Pokud má Wyvery chránit approval i před
agentem s hostitelskými nebo Docker právy, navrhni samostatnou hranici
důvěry: omezenou servisní identitu, izolované prostředí nebo kontrolované
API bez obecné správy kontejnerů. Označ to jako další návrh, ne jako
již implementovanou ochranu Approval MCP.

## 8. Požadovaný výstup agenta pro Wyvery

Nejdřív prozkoumej skutečný kód Wyvery. Nevymýšlej jeho existující
komponenty a bez zvláštního zadání nic nenasazuj ani neměň produkční přístupy.

Odevzdej:

1. Mapování „komponenta Approval MCP → dnešní stav Wyvery → chybějící část“.
2. Popis cest pro přihlášení člověka, připojení agenta, rozhodnutí o operaci,
   odemčení po restartu a odvolání přístupu.
3. Jasnou hranici důvěry: kde jsou upstream credentials a data key, kdo je
   může číst a které přímé cesty by gateway obcházely.
4. Návrh postupné implementace a migrace bez ztráty dosavadních dat a přístupů.
5. Testovací plán a výslovný seznam nepokrytých hrozeb. Odděl UX pohodlí
   od skutečného vynucení na serveru.
6. Mapování společných UI komponent, plán sjednocení vzhledu podle grafického
   manuálu a screenshoty ověřené v obou motivech a na mobilu i desktopu.

Minimální testovací scénáře pro návrh:

- Nepřihlášený nebo odvolaný agent neprovede chráněné volání; jiný agent
  nepoužije jeho grant ani nečte jeho neveřejnou historii.
- Ručně zadaný název skrytého nástroje neobejde filtr katalogu.
- Explicitní zákaz nepřebije dřívější grant; citlivý tool bez platného
  grantu opravdu čeká na člověka.
- Změna argumentů po schválení, expirované schválení a opakované rozhodnutí
  nepovolí jinou nebo podruhé spuštěnou čekající operaci. Nevyvozuj z toho
  obecnou exactly-once záruku přes restarty a externí systémy.
- OAuth refresh zachová konečnou platnost consentu; správně se vyhodnotí
  souběh, vypršení, revokace, origin a změna profilu.
- Bez environment klíče zůstane server po restartu locked; chybný klíč nebo
  poškozené šifrované soubory nesmějí způsobit start s prázdným stavem.
- Locked odpověď se neinterpretuje jako revokace identity klienta.
- Push a logy neprozradí credentials; záloha a obnova ověří skutečnou
  dostupnost dat, nejen kontrolní součty.
- Prokazatelně se ověří, zda agent nemůže gateway obejít přes přímou síť,
  Docker socket, volume, správu hostu nebo ukradenou admin session.

## Odkud číst implementaci

V referenčním commitu prostuduj zejména:

- `README.md`; `docs/operations/mcp-compatibility.md`, `deployment.md`
  a `encrypted-storage.md` — provozní kontrakty a jejich omezení.
- `apps/server/src/auth-routes.ts`, `passkey-service.ts`, `session-store.ts`
  a `admin/authorization.ts` — člověk, WebAuthn, session a CSRF.
- `apps/server/src/oauth-service.ts`, `oauth-routes.ts` — OAuth, PKCE,
  expirace, binding a refresh tolerance.
- `packages/gateway/src/token-service.ts`, `mcp-server.ts`, `catalog.ts`
  a `call-coordinator.ts` — agentní identita a cesta k vykonání nástroje.
- `packages/policy/src/profiles.ts`, `evaluate.ts`, `grants.ts`
  a `canonical-request.ts` — precedence pravidel a rozsah schválení.
- `apps/server/src/admin/approval-routes.ts`,
  `packages/gateway/src/approval-orchestrator.ts` — lidské rozhodnutí.
- `apps/server/src/storage-vault.ts`, `storage-server.ts`,
  `packages/state-store/src/storage-cipher.ts`,
  `apps/server/src/storage-unlock-push.ts` — odemčení, šifrování a výjimka push.
- `apps/server/src/setup/` — doplňková reference: deklarativní změna
  upstreamů vyžaduje autentikovaného žadatele, revizi plánu a nové ověření
  passkey; kontrola plánu a zápis probíhají ve společné transakční frontě.
- Odpovídající unit, integrační a browser testy. Dokumentace není náhradou
  za ověření konkrétního toku v kódu.
