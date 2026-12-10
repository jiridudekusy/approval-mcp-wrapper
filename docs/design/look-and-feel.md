# Approval MCP / Wyvery — look & feel a grafický manuál

## Účel a závaznost

Wyvery má působit jako součást stejné produktové rodiny jako Approval MCP:
stejné barvy, písmo, hustota, geometrie ovládacích prvků, stavy a způsob
zobrazování bezpečnostních rozhodnutí. Nejde o zadání nového vizuálního směru.

Referencí je Approval MCP v commitu
`e3460ec7dfb9e6ca63a6f735e21bedd2f77b387a`, ověřeno 11. listopadu 2026.
Wyvery si zachovává vlastní název, obsah a navigaci podle svých funkcí.
Stejná rodina neznamená přejmenovat Wyvery na Approval MCP nebo slepě
zkopírovat všechny jeho položky menu.

Rozlišuj tři druhy pokynů:

- **Existující reference:** konkrétní hodnoty níže a aktuální komponenty.
- **Pravidlo pro sjednocení:** požadavek, který má agent při úpravě Wyvery splnit.
- **Omezení reference:** existující CSS není důkaz bezchybné přístupnosti;
  neověřené či nefunkční detaily se nemají přebírat jako požadavek.

### Soubory k předání agentovi

- [Vizuální přehled komponent](approval-ui-reference.html) — skutečné CSS,
  živé přepnutí light/dark, příklady formulářů, stavů a detailu schválení.
- [Design tokens JSON](design-tokens.json) — strojově čitelné hodnoty obou témat.
- [Design tokens CSS](design-tokens.css) — export stejných CSS proměnných.
- [Bezpečnostní a autorizační model](../agent-briefs/wyvery-approval-auth-model.md)
  — vizuální význam musí souhlasit se skutečným stavem serveru.

Přehled komponent je dokumentační stránka bez backendu. Její tlačítka
neprovádějí skutečnou autorizaci, změnu nastavení ani odeslání notifikace.
Lze ji otevřít jako místní HTML soubor. Používá relativní cesty do tohoto
repozitáře, proto nepřenášej samotné HTML bez stylů a assetů.

### Vizuální reference

Snímky stejného přehledu ve dvou motivech. Další příklady a přepínání tématu
jsou v HTML výše; nejde o nový návrh vzhledu Wyvery.

![Světlý motiv — paleta, typografie a komponenty](reference-light.png)

![Tmavý motiv — stejné komponenty a stavové barvy](reference-dark.png)

## 1. Charakter rozhraní

Klidné řídicí centrum pro citlivé operace: přehledné, střídmé, technicky
přesné, ale čitelné pro člověka. Světlé plochy nebo tmavý slate základ,
modrá pro primární interakci, jemné oddělení ploch a prostor mezi skupinami.

- Obsah má přednost před dekorací. Hlavní informace není obří UUID ani JSON.
- Karty mají jemný border, omezený stín a přiměřený radius. Nepřidávej
  barevné gradienty na každou plochu ani nadměrný skleněný efekt.
- Výrazný modrý gradient patří především ke značce. Login může mít velmi
  jemný radiální akcent; pracovní obrazovky zůstávají klidné.
- Nebezpečí se značí podle významu konkrétní operace, nikoli automaticky
  červeně u úplně každého nástroje.

## 2. Barvy a sémantické tokeny

Používej názvy tokenů, ne vlastní odhady barev na jednotlivých stránkách.
Úplných 27 tokenů v každém tématu, včetně stínů, je v JSON/CSS exportu.

| Úloha / token | Light | Dark |
| --- | --- | --- |
| Primární akce `--primary` | `#2563eb` | `#60a5fa` |
| Hover `--primary-hover` | `#1d4ed8` | `#93c5fd` |
| Text odkazu `--primary-text` | `#1d4ed8` | `#93c5fd` |
| Jemný akcent `--primary-ultra` | `#eff6ff` | `rgb(59 130 246 / 0.12)` |
| Hlavní plocha `--surface` | `#ffffff` | `#121a28` |
| Zvýšená plocha `--surface-raised` | `#ffffff` | `#172131` |
| Vnitřní plocha `--surface-soft` | `#f8fafc` | `#0f1724` |
| Pozadí `--ground` | `#f3f6fb` | `#0b111b` |
| Navigace `--sidebar` | `#fbfcfe` | `#0e1622` |
| Hlavní text `--fg` | `#172033` | `#dce5f1` |
| Nadpis `--fg-strong` | `#0f172a` | `#f8fafc` |
| Sekundární text `--muted` | `#64748b` | `#8fa0b7` |
| Border `--line` | `#d8e0ea` | `#2b394c` |
| Úspěch / allow `--positive` | `#15803d` | `#4ade80` |
| Varování / čekání `--warning` | `#c2410c` | `#fb923c` |
| Chyba / deny `--negative` | `#b91c1c` | `#f87171` |

Pro pozitivní, varovné a negativní podklady používej `--pos-soft`,
`--warn-soft`, `--neg-soft`. Nekresli velké plochy plnou stavovou barvou.
Akce, hranice a text musí mít správnou dvojici pro aktuální téma.
V existující `.primary` je text bílý ve light a `#08111f` v dark; nelze tedy
mechanicky použít bílý text na každou světlou modrou nebo červenou plochu.

Význam barvy musí doplnit text a případně ikona. Zelený puntík sám nestačí
k rozlišení „připojeno“, „operace povolena“ a „server odemčen“.

## 3. Typografie a obsah

Používej lokálně hostované fonty z `apps/web/public/assets/fonts/`;
nepřidávej závislost na externím fontovém CDN. Při převzetí assetů ověř
jejich licenci a zachovej příslušná oznámení.

| Prvek | Existující reference |
| --- | --- |
| Běžný obsah | `Roboto, Arial, sans-serif`, 14 px, řádkování 1.5 |
| Nadpis stránky | 25–30 px přes `clamp`, váha 650, řádkování 1.18 |
| Nadpis sekce | 18 px, váha 650 |
| Malý nadpis / label | 14 px, váha 650 |
| Popis stránky | 15 px, `--muted` |
| Technický údaj | `Roboto Mono`, obvykle 12–13 px podle komponenty |
| Nadpis detailu schválení | Roboto 22 px / 1.3, váha 650 |
| Login / samostatný consent | Větší typografie podle existující komponenty; nepřebírat do každé karty. |

ID, alias, URL nebo kód mohou být monospace. Nadpis celé operace, kontakty,
popisy a zprávy jsou běžné písmo. Nezmenšuj zásadní údaje, aby se „nějak vešly“.

V hlavním obsahu má být například **Klasická masáž**, pod tím menší
`ID 62431`, nikoli velký serializovaný `{ id, name }`. U zprávy ukaž jméno
kontaktu nebo chatu i text zprávy; identifikátor ponech jako doplněk.
Dlouhé UUID nezaplňují nadpis. Celý identifikátor je dostupný v rozbalovacím
technickém detailu nebo kopírování, ne nenávratně useknutý.

### Datum a čas

- Používej společné formátovací funkce a aktivní jazyk.
- Český příklad: `11. 11. 2026 v 14:30`; anglický příklad:
  `11/11/2026 at 14:30`. Čas je 24hodinový.
- ISO datum s časovým offsetem převeď jako okamžik do uživatelského pásma.
  Hodnotu bez offsetu nezaměňuj za UTC okamžik a neposouvej její zadaný
  místní čas. Samotné datum nesmí dostat smyšlenou půlnoc.
- Raw ISO patří do technického detailu, ne do hlavního čitelného nadpisu.
- Pokud je pásmo pro rozhodnutí významné nebo uživatel pracuje napříč pásmy,
  přidej jasný kontext. Chybějící pásmo nedohaduj.

Reference: `apps/web/src/i18n/date-time.ts` a její testy.

## 4. Rozložení, velikosti a spacing

| Prvek | Existující reference |
| --- | --- |
| Desktop sidebar | 252 px; při šířce do 1120 px 226 px |
| Obsah stránky | max. 1260 px; Access max. 1440 px |
| Padding stránky | 38 px nahoře, 44 px vodorovně, 56 px dole |
| Menší desktop | 30 px vodorovně |
| Mobilní stránka | 26 px nahoře, 20 px vodorovně, 34 px dole |
| Page header | nadpis + popis vlevo, kontextové akce vpravo, 26 px mezera pod headerem |
| Základní input/select | min. výška 42 px, padding 9 × 11 px, radius 9 px |
| Základní button | min. výška 38 px, padding 8 × 14 px, radius 9 px |
| Compact button | min. výška 36 px, padding 7 × 12 px |
| Standardní karta / dialog | radius 16 px; běžně padding 24–26 px |
| Consent / login karta | existující větší geometrie, například consent max. 680 px a radius 24 px |
| Běžná ikona | 16 px; některé navigační a stavové varianty 18–20 px |

Pro nové layoutové mezery preferuj stupnici 4, 8, 12, 16, 20, 24, 32,
40, 48 px. Je to sjednocující pravidlo pro nový kód, nikoli tvrzení, že
všechny dosavadní komponenty používají výhradně tuto stupnici. Existující
specifickou komponentu nepřekresluj kvůli rozdílu jednoho pixelu.

Prázdné místo má seskupovat informace. Nepřidávej náhodné pevné výšky
formulářů, prázdné řádky nebo dlouhé mezery k „dorovnání“ sousedního sloupce.

## 5. Komponenty a jejich chování

### Navigace a hlavička

Vlevo značka, pod ní hlavní oblasti. Aktivní položka používá jemný modrý
podklad, modrý text a jasný selected stav. Nastavení jazyka, tématu a odhlášení
je konzistentně v patičce sidebaru, na mobilu v horní liště.

Názvy sekcí jsou stabilní a každá hlavní sekce má vlastní route v URL.
Browser Back/Forward, reload a přímý odkaz na detail mají zachovat význam
obrazovky. Mobilní navigace musí odpovídat skutečným funkcím Wyvery, ne
obsahovat nefunkční kopie menu Approval MCP.

### Tlačítka

- **Primary:** hlavní potvrzující akce v daném rozhodovacím bloku.
- **Secondary:** zrušit, zavřít nebo méně důležitá alternativa.
- **Text action:** lokální úkon jako refresh, náhled či rozbalení.
- **Destructive:** konkrétně označené zamítnutí/smazání, oddělené od potvrzení.
  Důsledek vyplývá i z textu; zrušení dialogu není totéž jako zamítnutí žádosti.
- **Disabled/loading:** nedovoluje další odeslání, zachovává smysluplný text
  a rozměr. Nesmí zmizet bílý text na bílém nebo prázdný neoznačený button.

Icon-only akce musí mít dostupný název. Pro hlavní nebo rizikovou akci
preferuj ikonu s textem, nikoli hádání významu symbolu.

### Formuláře a filtry

Label je nad polem, helper a chyba pod ním. Checkbox má vlastní flex řádek
s textem vedle sebe; nepřebírá sloupcový grid běžného textového inputu.
Focus ring je vně pole a nesmí překrývat label. U formulářů používej
`minmax(0, 1fr)` a `min-width: 0`, aby URL nebo dlouhá metadata nerozbily grid.

Textové vyhledávání a select filtru mají shodné výšky a zarovnání. Placeholder
nenahrazuje label. Validace má určit konkrétní problém u pole, neztratit
dosavadní hodnoty a nevyzradit secret. Hesla/Authorization se nezobrazují
v prostém textu ani v ukázkových snímcích s reálnými daty.

### Stavové štítky

`Allow` = zelená + check; `Require approval` = varovná barva + čekání;
`Deny` = červená + zákaz; `Not available` = neutrální stav. Tyto poslední dva
stavy neslučuj. Připojení SSE má odlišný text pro live a reconnecting.
Odemčeno, přihlášeno a schváleno jsou jiné informace — ne jeden společný
„vše v pořádku“ badge.

### Karty upstreamů, zařízení a pluginů

Nejdřív čitelný název a popis, pak alias/URL/metadata, bokem příslušné
badges a akce. Na menší šířce se badges a akce přesunou pod identitu,
nepřekrývají ji. Test notifikace a odebrání zařízení jsou odlišné akce;
vysvětli, zda výsledek znamená přijetí providerem nebo skutečně ověřené zobrazení.

### Detail schválení

Pořadí: co se má stát → kdo to žádá a kde → cíl/obsah/termín → rozsah
případného grantu → rozhodnutí. Názvy zobrazuj s ID jako podružným údajem.
Nevyřešený kontakt či událost se nesmějí tvářit jako ověřené.

Relevantní informace musí být vidět bez otevírání JSONu. Technické argumenty
jsou dostupné přes disclosure. Vizuálně rozliš informační, varovnou a
nebezpečnou sekci; barva není náhradou za konkrétní vysvětlení dopadu.
Změna upstreamu ukazuje starou i novou URL a označená změněná pole.

Dialog má dostupný název, rozumný počáteční focus, uzavírání Escape,
navrácení focusu spouštěcímu prvku a správný Tab cyklus včetně textarea.
Zavření dialogu není schválení ani automatické zamítnutí backendové žádosti.
Referenční hook je vodítko, ne důkaz kompletního pokrytí všech focusovatelných prvků.

### Loading, empty, error, offline a locked

- Prázdný seznam má vlastní panel, ikonu, nadpis a stručné vysvětlení.
  Text nesmí být nalepený na horním borderu prázdné tabulky.
- „Zatím žádná historie“ se liší od „filtrům neodpovídá žádný záznam“.
- Loading nemá na okamžik předstírat prázdný úspěšně načtený seznam.
- Chyba má popis a relevantní retry; nesmí se vydávat za „nic tu není“.
- Offline/reconnecting zachovává kontext. Locked storage není logout ani
  revokace MCP tokenu. GUI musí tento rozdíl umět vysvětlit.

## 6. Light/dark a responsivita

Všechny pracovní plochy, modály, inputs, code bloky, hover, focus, disabled
i prázdné/chybové stavy mají použitelné oba motivy. Nespoléhej na invertování
barev nebo černé logo na tmavém pozadí. Téma přepíná
`document.documentElement.dataset.theme` a `color-scheme`.

První návštěva respektuje `prefers-color-scheme`, pokud není uložená explicitní
volba. Explicitní volba zůstává po reloadu. Ve Wyvery použij jeho vlastní
persistentní klíč, ne náhodně kopírovaný klíč jiné aplikace.

Existující breakpointy: 1120 px pro kompaktní desktop, 900 px pro mobilní
shell, 680 px pro užší formuláře a 520 px pro jeden sloupec setup detailu.
Při převzetí zachovej účel breakpointu, nikoli nefunkční pevnou šířku.
Mobilní shell má horní lištu 66 px a spodní navigaci 70 px; obsah i akce
počítají s těmito lištami a safe-area, aby nebyly schované pod navigací.

Nové dotykové akce mají mít praktický cíl přibližně 44 × 44 px, i když je
samotná ikona menší. To je požadavek pro přenos/nové komponenty; ne tvrzení,
že všechny současné kompaktní prvky tento rozměr již mají.

## 7. Přístupnost a motion

Zachovej sémantické button/input/select/textarea, viditelný focus a ovládání
klávesnicí. Aktuální focus styl používá vnější ring, nikoli přerýsování
textu. Zkontroluj výsledný kontrast normálního textu alespoň 4.5:1 a velkého
textu 3:1; netvrď plošnou shodu jen podle existence palety. Pozornost věnuj
zejména stavovým a destruktivním tlačítkům v dark theme.

Požaduj čitelnost při zoomu 200 %, dostupné názvy ikonových akcí a nezávislost
významu na barvě. Hover není jediná cesta k důležité informaci.
Existující přechody jsou většinou 140 ms ease. Respektuj
`prefers-reduced-motion` a vypni nepotřebné animace, včetně pulzování.

## 8. Implementační postup pro agenta

1. Přečti tento manuál i původní autorizační zadání a prohlédni přehled
   komponent v obou tématech. Zmapuj existující komponenty Wyvery.
2. Převezmi sémantické theme tokeny do společné vrstvy. Preferuj sdílený
   theme/component balíček, pokud to architektura obou aplikací umožní;
   existence takového balíčku není tímto zadáním předstírána.
3. Vytvoř či uprav společné primitives: Button, Field, Select, Card, Badge,
   Dialog, EmptyState, AppShell, TechnicalDisclosure a DateTime.
4. Teprve potom sjednoť login/consent/unlock, seznamy, detail schválení,
   nastavení a historii. Nepřidávej do každé stránky vlastní konkurenční styl.
5. Zkontroluj reálné obrazovky screenshoty a interakcemi, ne pouze buildem.
   Popiš, které chování je skutečně připojené k backendu.

Testovací matice: light/dark × čeština/angličtina × 390, 768, 1440 px;
navíc reflow na 320 px a klíčové obrazovky při 200% zoomu. Jde o ověřovací
šířky, ne o nové povinné breakpointy.

Akceptační kontrola:

- [ ] Shodná paleta, písma, radius a základní geometrie oproti referenci.
- [ ] Všechny form controls mají čitelné labely, focus a správné zarovnání.
- [ ] Primární/destruktivní akce jsou zřetelné v obou motivech.
- [ ] Dlouhá URL, UUID, text zprávy a české překlady nepoškodí layout.
- [ ] Žádný hlavní titulek není nahrazen samotným ID nebo JSON objektem.
- [ ] Datum a čas jsou formátované jednotně a správně podle jejich významu.
- [ ] Loading/empty/error/offline/locked mají odlišné a pravdivé stavy.
- [ ] Dialog lze celý použít klávesnicí; focus nezmizí mimo otevřený dialog.
- [ ] Mobilní obsah ani potvrzovací akce nezakrývá navigace nebo klávesnice.
- [ ] Přepínače tématu/jazyka jsou dohledatelné a volba se neztrácí.
- [ ] Screenshoty neobsahují skutečné credentials či osobní data.
- [ ] Změny vzhledu neobcházejí serverové oprávnění ani čekání na schválení.

## 9. Zdroj pravdy a aktualizace

Vzhled dnes není samostatný distribuovaný design-system balíček. Hlavní
zdroj je `apps/web/src/styles.css`; chování je v komponentách a hooks.
Nekopíruj ručně celou aplikaci do Wyvery. Zkopírované globální CSS může
nechtěně ovlivnit jiné části jeho UI; používej vědomé mapování a scoping.

Export palety vytvoříš nebo ověříš:

```bash
node scripts/export-design-tokens.mjs
node scripts/export-design-tokens.mjs --check
```

Přehled komponent lze ověřit Playwrightem s nainstalovaným Chromium:

```bash
node scripts/verify-design-reference.mjs
```

Tato kontrola používá jen dočasný lokální server statických souborů.
Ověřuje light/dark na 320, 390, 768 a 1440 px, načtení assetů, absenci
vodorovného overflow, persistenci motivu a základní lokální interakce.
Znovu vytvoří oba referenční PNG snímky. Měří také kontrast konkrétního
primárního tlačítka; **není to kompletní audit přístupnosti ani test
backendového schvalování**. Existující browser lze zvolit přes
`DEMO_CHROMIUM_EXECUTABLE`.

JSON zaznamenává poslední commit, který změnil stylesheet, a SHA-256 jeho
obsahu. Commit exportovaných tokenů proto může být starší než merge commit
referenční aplikace; nejde o jinou paletu. Při další změně designu aktualizuj
reference vědomě a proveď opět screenshotové porovnání obou aplikací.

Další zdroje: `components/app-shell.tsx`, `components/icon.tsx`,
`theme/theme.tsx`, `i18n/i18n.tsx`, `i18n/date-time.ts`,
`hooks/use-dialog-lifecycle.ts`, `pages/login.tsx`, `pages/oauth-consent.tsx`
a komponenty schválení. Cesty jsou relativní k `apps/web/src/`.

Referenční SVG ikony jsou v `apps/web/public/assets/icons/` a využívají
`currentColor` přes CSS masku. Použij tutéž sadu podle domény; nepřimíchávej
emoji nebo vizuálně nesouvisející knihovnu ikon.
