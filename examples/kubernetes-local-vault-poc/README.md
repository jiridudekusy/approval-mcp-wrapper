# Lokální Kubernetes MCP server s kubeconfigem ve vaultu: PoC

Tento příklad spouští [containers/kubernetes-mcp-server](https://github.com/containers/kubernetes-mcp-server) jako **samostatný lokální proces**. Schvalovací plugin `approval-mcp-plugin-kubernetes` zůstává prezentačním pluginem; sám proces nespouští. Kubernetes MCP server používá nativní Kubernetes API a nepotřebuje `kubectl`. Potřebuje cestu ke kubeconfigu; jeho `--config -` čte TOML ze stdin pouze v HTTP režimu.

## Co PoC dělá

1. Načte kubeconfig ze stdin, zkontroluje formát a uloží ho do izolované instance skutečného `StorageVault` a šifrovaného `ConfigStateStore` Approval MCP. Na disku ve vaultu je pouze šifrovaný stav.
2. Při běhu vault odemkne, načte kubeconfig, uzavře vault a vytvoří soubor s právy `0600` na linuxovém `/dev/shm` (ověří, že jde o `tmpfs`).
3. Spustí předem určenou binárku bez shellu a bez zděděných proměnných prostředí. TOML s cestou ke kubeconfigu pošle na stdin, server poslouchá na `127.0.0.1`, má `cluster_auth_mode = "kubeconfig"`, `read_only = true`, jen `core` toolset a seznam povolených nástrojů `pods_list_in_namespace`, `pods_get`, `pods_log`.
4. Po ukončení procesu smaže adresář na `tmpfs`. Kubeconfig není v argv ani v prostředí dítěte; v běžícím procesu a na `tmpfs` však existuje v otevřené podobě. Proces se stejným UID nebo root ho za běhu může číst. `tmpfs` může být odložený do swapu; provozní konfigurace swapu je další bezpečnostní podmínka.

PoC přijímá pouze kubeconfig s **jedním clusterem, uživatelem a kontextem**, statickým bearer tokenem a případně vloženou CA (`certificate-authority-data`). Odmítá `users[].user.exec`, autentizační pluginy, externí soubory, proxy, HTTP adresy clusteru, neplatný či nejednoznačný YAML a neznámé vlastnosti. Pro cloudové `exec` kubeconfigy vytvořte samostatnou ServiceAccount s omezeným RBAC a použijte její token. `read_only` a seznam nástrojů jsou doplňková ochrana; skutečnou hranici přístupu tvoří [Kubernetes RBAC](https://github.com/containers/kubernetes-mcp-server/blob/main/docs/configuration.md#cluster-authorization). Příklad [rbac-read-pods.yaml](./rbac-read-pods.yaml) omezuje čtení podů a logů na jeden namespace. Přístup ke konkrétnímu podu dále řešte přes `resourceNames` pro příslušné operace, nikoli pouze schválením v pluginu. PoC neobnovuje tokeny po vypršení; jejich rotaci musí zajistit provozovatel.

## Vyzkoušení na Linuxu

Z checkoutu Approval MCP s Node.js 24:

```bash
npm ci --ignore-scripts
npx tsc -b apps/server
export KUBERNETES_POC_MASTER_KEY="$(openssl rand -base64 32)"
node examples/kubernetes-local-vault-poc/cli.mjs import \
  --vault-dir "$PWD/.kubernetes-poc-vault" < /cesta/k/omezenemu/kubeconfigu
node examples/kubernetes-local-vault-poc/cli.mjs run \
  --vault-dir "$PWD/.kubernetes-poc-vault" \
  --binary /absolutni/cesta/kubernetes-mcp-server \
  --port 8765
```

Pro druhý příkaz použijte **stejný** `KUBERNETES_POC_MASTER_KEY`; uložte jej ve svém správci tajemství. Použijte nový klíč, nikoli produkční `APPROVAL_MCP_MASTER_KEY`. PoC ho načítá z prostředí procesu CLI, a proto je během jeho běhu přístupný procesům se stejnými právy; `cli.mjs` jej před spuštěním Kubernetes serveru z prostředí odstraní. Původní `/cesta/k/omezenemu/kubeconfigu` zůstává na disku, dokud ji sami neodstraníte. Nepoužívejte běžné `~/.kube/config` s administrátorským účtem.

CLI vypíše `http://127.0.0.1:8765/mcp`. Pokud Approval MCP běží jako Node proces ve stejném síťovém prostoru, přidejte tuto adresu jako HTTP upstream, povolte privátní síť a přiřaďte zveřejněný prezentační plugin `kubernetes`. V Access → Profiles nastavte pravidla pro jeho nástroje. Pokud Approval MCP běží v jiném kontejneru, `127.0.0.1` ukazuje na jiný procesní síťový prostor; tento PoC nepřipojujte přes veřejně vystavený port. Pro kontejnerovou variantu je potřeba řízený sidecar nebo stejný síťový prostor a konkrétní síťová pravidla.

Prezentační plugin nabízí opakovatelná schválení namespace a podu jen při explicitních argumentech `context` a `namespace`; v tomto PoC je `context` jediný název z importovaného kubeconfigu. Lokální HTTP endpoint nemá vlastní autentizaci; jiné procesy ve stejném síťovém prostoru mohou volat jeho nástroje přímo. Proto musí být token v kubeconfigu sám omezený pomocí RBAC a toto není hotová produkční integrace.

## Proč oddělený vault

PoC **nesmí** běžet nad aktivním produkčním datovým adresářem Approval MCP. Používá stejnou implementaci šifrování a úložiště, ale má vlastní izolovaný adresář s kontrolní značkou. Dva nezávislé procesy zapisující do stejného `ConfigStateStore` by mohly poškodit stav. CLI přijme jen adresář vytvořený tímto PoC nebo nový prázdný adresář s právy `0700`.

Pro integraci do běžícího Approval MCP by další krok vypadal takto:

- Po odemčení `StorageVault` rozšířit `buildRuntime` o správce místních upstream procesů. Ten musí používat **stejný** `stateStore` a ukončit dítě při zamčení, zastavení nebo změně upstreamu.
- Přidat autentizovaný administrátorský import kubeconfigu do šifrovaného stavu a nikdy nevracet jeho obsah v API, exportu historie nebo logu. Binárka a bezpečné argumenty musí být pevně konfigurovány provozovatelem, nikoli agentem či obecným upstream formulářem.
- Přidat typ místního upstreamu, správu jeho životního cyklu, health a synchronizaci s `UpstreamRegistry`. Teprve potom instalovat prezentační plugin na tento upstream.
- Zabránit obcházení schvalování přímým voláním lokálního HTTP endpointu (izolace síťového prostoru nebo autentizované spojení) a při zamčení vaultu ukončit proces i odmítnout jeho upstream.
- Pro běh v Dockeru přibalit ověřenou verzi binárky a poskytnout privátní `tmpfs`. Pro macOS bez Linux `tmpfs` připravit zvláštní bezpečný přenos; tento PoC tam záměrně odmítne zapsat kubeconfig na obyčejný disk.

PoC neověřuje skutečné připojení ke clusteru. Automatické testy používají syntetický kubeconfig a falešný proces, který kontroluje předání cesty, oprávnění souboru a úklid. Ruční smoke test s upstream binárkou v0.1.3 na Linuxu ARM64 ověřil start, odpověď `GET /healthz` (HTTP 200) a úklid; testoval pouze neexistující lokální cluster.
