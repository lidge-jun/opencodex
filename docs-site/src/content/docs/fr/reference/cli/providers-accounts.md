---
title: CLI Fournisseurs, comptes et modèles
description: Commandes de configuration du fournisseur, d'informations d'identification, de quota et de catalogue de modèles.
---

Ces commandes configurent les fournisseurs en amont, authentifient les comptes, gèrent les pools d'informations d'identification et contrôlent le catalogue de modèles exposé à Codex.

## Fournisseurs

### `ocx provider <subcommand>`

Gestion des fournisseurs non interactive. Les entrées de registre sont classées par nom ; un nom personnalisé nécessite
à la fois `--adapter` et `--base-url`.

| Sous-commande | Drapeaux pris en charge | Actions |
| --- | --- | --- |
| `list` | `--json`, `--jsonl` | Répertoriez les fournisseurs configurés et les entrées de registre restantes. `--jsonl` émet un objet JSON par fournisseur configuré et par ligne. |
| `add <name>` | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--default-model <model>`, `--set-default`, `--force`, `--json`, `--sync` | Enregistre localement. `--force` autorise le remplacement ; `--sync` tente la synchronisation en sortie JSON comme en sortie texte. |
| `edit <name>` | indicateurs de champ du fournisseur, `--headers <json>`, `--json` | Modifiez les champs de fournisseur en direct validés sans remplacer les pools de clés. `--headers` fusionne les en-têtes de requête personnalisés ; passez `{}` ou `-` pour les effacer. |
| `test <name>` | `--json` | Sondez le véritable point de terminaison du modèle en amont. |
| `show <name>` | `--json` | Afficher la configuration avec les clés API masquées. |
| `remove <name>` | `--json` | Supprimer un fournisseur autre que celui par défaut ; le dernier fournisseur ne peut pas être supprimé. |
| `set-default <name>` | `--json` | Sélectionnez un fournisseur existant par défaut. |
| `selected <name>` | `--set <ids>`, `--clear`, `--json` | Lisez ou mettez à jour la liste autorisée du modèle de fournisseur. |
| `quota` | `--refresh`, `--json` | Lire les rapports sur les quotas des fournisseurs. |
| `presets` | `--json` | Répertoriez les préréglages du fournisseur de tableau de bord. |
| `account-mode` | `pool`, `direct`, `--json` | Sélectionnez le routage de compte mutualisé ou direct Codex. |
| `import-cc-switch` | `--source <FILE>`, `--provider <id>`, `--apply`, `--restore`, `--allow-private-network`, `--json` | Prévisualiser, appliquer sélectivement ou restaurer des entrées de fournisseurs sans clé depuis une base SQLite (`cc-switch.db`) ou un fichier JSON CC-Switch. |

Par défaut, `add`, `remove` et `set-default` modifient la configuration locale. Ajoutez `--live` pour modifier le proxy actif, et `--yes` pour une suppression en direct. `--sync --json` tente aussi la synchronisation après enregistrement ; en cas d’échec, la sauvegarde reste acquise, avec un code non nul et `needsSync: true`. `--live` et `--sync` sont incompatibles. Voir le [guide anglais](/reference/cli/providers-accounts/#snapshot-edit-and-apply-with-a-baseline) pour pacing et snapshot/apply.

```bash
ocx provider list --json
ocx provider list --jsonl
ocx provider test ark
ocx provider add anthropic --api-key sk-ant-... --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx models --provider anthropic --json
ocx models live --provider ark --json
```

`--jsonl` écrit uniquement les fournisseurs configurés, un objet JSON par ligne. Chaque objet contient les mêmes champs qu’un élément du tableau `configured` de `--json`, sans le résumé `registryCount`. Les scripts peuvent traiter les objets ligne par ligne. `--json` et `--jsonl` ne peuvent pas être combinés.

:::caution[Les en-têtes personnalisés ne sont pas un canal d'identification]
`--headers` est destiné aux métadonnées de requête non secrètes : conseils de routage, locataire ou
sélecteurs de projets, identifiants de traçage. Ce n'est **pas** un endroit pour mettre l'authentification
matériel, et le validateur rejette les noms d'en-tête d'identification standard
(`Authorization`, `X-Api-Key`, `Cookie` et le reste) avec un pointeur vers
`apiKey` / `authMode`.

Le validateur ne peut pas reconnaître un nom arbitraire tel que `X-My-Token`, donc le
la frontière est à vous de la respecter. Deux raisons pour lesquelles c'est important :

- Le JSON est un argument de ligne de commande, donc un secret qu'il contient atterrit dans l'historique du shell
  et dans la liste des processus, où tout autre processus sur la machine peut le lire
  avant que le CLI ne rédige quoi que ce soit.
- Les valeurs d'en-tête sont conservées dans `config.json` en texte clair, contrairement aux clés API,
  qui ont leur propre chemin de stockage et de masquage.

Utilisez `--api-key` ou un identifiant OAuth pour tout ce qui est secret.
:::

### Import de fournisseurs CC-Switch sans clé

```bash
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db
ocx stop
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db --provider my-provider --apply
# Démarrez le proxy dans un autre terminal (ou exécutez ocx ensure), puis ajoutez les clés :
ocx start
printf '%s\n' "$API_KEY" | ocx account add-key my-provider

# Chemin d’annulation distinct (arrêtez d’abord le proxy ; supprime uniquement les entrées sans clé non modifiées) :
ocx stop
ocx provider import-cc-switch --restore
```

`ocx provider import-cc-switch` projette des valeurs **uniquement** depuis une liste blanche explicite de champs de métadonnées non secrets (identifiants de fournisseur, types d’application, URL de base, dialectes et modèles par défaut) à partir d’une base SQLite ou d’un fichier JSON CC-Switch ordinaire. Les octets de la source et de la configuration intégrée sont lus de manière transitoire pour analyser l’entrée, tandis que les champs secrets, noms libres et commentaires TOML sont ignorés au niveau des octets, ne sont jamais décodés en chaînes, écrits ni journalisés, et les tampons d’octets transitoires sont remis à zéro dans `finally`. Les règles strictes de chemin d’URL (`http(s)://host[:port]` sans chemin ou avec 1 à 4 segments d’API en minuscules `[a-z0-9._-]` tels que `/v1`, `/api/v1` ou `/compatible-mode/v1`) et les contrôles syntaxiques d’identifiant/modèle servent de défense en profondeur sans faire écho aux valeurs rejetées. Les fichiers sources sont ouverts une seule fois avec vérification de descripteur `O_NOFOLLOW | O_NONBLOCK` et désérialisés en lecture seule en mémoire pour SQLite sans fichier temporaire ; les fichiers SQLite ayant plusieurs liens physiques (`nlink > 1`) sont refusés afin d’empêcher le contournement des contrôles de fichiers annexes, et si un fichier voisin `-wal` ou `-journal` est non vide, l’import refuse et demande de fermer CC-Switch (ou de consolider la base) avant de réessayer. N’importez que depuis une source locale CC-Switch de confiance et vérifiez chaque ID, modèle et `baseUrl` affichés avant d’ajouter des identifiants :

- **Aperçu (par défaut) :** exige `--source <FILE>`, n’écrit rien et indique les entrées découvertes, éligibles, en conflit et invalides.
- **Application (`--apply`) :** exige `--source <FILE>` et un proxy arrêté (`ocx stop`), et est refusée sur un Remote Link Child. Répétez `--provider <id>` pour n’importer que certaines entrées, ou passez `--allow-private-network` pour autoriser les URL de bouclage ou de réseau privé. Même sans aperçu préalable, `--apply` affiche chaque ID de fournisseur, modèle par défaut et URL de destination avant d’écrire les entrées sans clé et le journal d’annulation `$OPENCODEX_HOME/cc-switch-provider-import-journal.json` (`stdout` en mode texte, `stderr` en mode `--json`) ; un second `--apply` est refusé tant qu’un journal actif existe. Vérifiez les entrées affichées, démarrez le proxy (`ocx start` dans un autre terminal ou `ocx ensure`), puis ajoutez les clés avec `printf '%s\n' "$API_KEY" | ocx account add-key <provider>` (entrée standard redirigée) ou `ocx login <provider>`.
- **Restauration (`--restore`) :** chemin d’annulation distinct (et non la suite de l’ajout d’identifiants) qui exige un proxy arrêté (`ocx stop`), est refusé sur un Remote Link Child et n’accepte ni `--source`, ni `--provider`, ni `--allow-private-network`. Il inspecte `auth.json` en lecture seule au niveau des octets (échec fermé s’il est illisible ou mal formé) et ne supprime du journal actif que les fournisseurs qui correspondent encore à leur état importé sans clé et qui ne sont ni sélectionnés comme `defaultProvider` ni référencés par le routage, les combos, la politique de repli (fallback policy), les comptes OAuth ou les clés API.

## Authentification

### `ocx login <provider>`

Démarrez le flux de connexion enregistré du fournisseur. Les fournisseurs OAuth ouvrent un navigateur et stockent
sous `~/.opencodex/` des informations d’identification actualisées automatiquement. Les fournisseurs à clé API
ouvrent leur tableau de bord de clés, demandent la clé, la valident lorsque c’est possible, puis enregistrent la
configuration de fournisseur obtenue. Lorsque le nom est absent ou inconnu, la commande affiche les identifiants
de fournisseurs OAuth et à clé API actuellement acceptés.

Utilisez la même commande pour **réauthentifier** après `ocx status` / `ocx doctor` rapports
réauthentification requise ou échec de l'actualisation du terminal (ou utilisez Réauthentifier dans le tableau de bord).
Les comptes du pool Codex ne font pas partie des fournisseurs OAuth ou API-key ci-dessus, mais
`ocx login codex` les atteint : la commande est routée vers la connexion au pool de comptes, si bien que
`ocx login codex --reauth` équivaut à `ocx account reauth codex`. Le pool de comptes Codex du tableau de
bord (**Réauthentifier**) fait de même. Cette route s'exécute dans le proxy, elle en exige donc un en
cours d'exécution.

```bash
ocx login xai
ocx login anthropic
```

Un proxy déjà en cours d'exécution récupère le nouvel identifiant sans redémarrage : le CLI lui demande de
rechargez ce fournisseur à partir du disque et la demande ne contient aucune information d'identification propre. Si le
le proxy en cours d'exécution ne peut pas accepter cette demande - le plus souvent parce qu'il a démarré à partir d'une version antérieure
rechargement attesté : la connexion réussit toujours et les informations d'identification sont toujours écrites sur le disque, mais le
le processus live continue de servir le précédent. Le CLI le dit et vous demande de redémarrer :

```text
⚠️  A proxy is running but could not reload this provider (unattested-target).
   The credential is saved to disk; the running proxy keeps using the previous one.
   Restart it to pick this up: ocx restart
```

### `ocx logout <provider>`

Supprimez les informations d'identification OAuth stockées pour un fournisseur.

## Comptes et pools de clés

### `ocx account <subcommand>`

Répertoriez et changez de compte de fournisseur et de pools de clés API via le proxy en cours d'exécution. L'aide expédiée
la surface est :

```text
Usage: ocx account <list|history|low-quota-events|quota|diagnostics|failover|current|use|clear|refresh|auto-switch|alias|preserve-signed-in|priority|pause|resume|pause-exhausted|reset-affinity|routes|pool|credits|use-remaining|quota-activation|login|reauth|code|cancel|remove|clear-cooldown|probe|add-key|import|import-orca|agy|reset-credits|grok-reset-coupons|anthropic-reset-grants|main> ...

list [provider]     Codex account pool, OAuth accounts and API keys (identifiers shown masked as the API returns them).
history openai <pool-account-id> [--limit <1-200>]  Recent routing decisions for one Codex pool account.
current <provider>  Show the active account or key.
use <provider> <id|alias|main|auto> Switch the active credential; 'main' selects the Codex App login, 'auto' clears the selection unless an account carries that id.
clear <provider>  Clear the manual Codex account selection unconditionally.
refresh <provider>  Force-refresh Codex or provider quota reports.
auto-switch <provider> <on|off|status|threshold N>  Control the Codex or generic OAuth pool threshold.
alias <provider> <id|alias> <display-name|->  Set or clear an account's display name; '-' clears it.
pause <provider> <id|alias|main>  Hold an account out of automatic selection.
resume <provider> <id|alias|main>  Return a paused account to automatic selection.
pause-exhausted <provider>  Pause every account whose quota is spent.
clear-cooldown <openai|anthropic> <id|alias|main>  Drop a cooldown the proxy set after an upstream failure.
reset-affinity <anthropic|anthropic2> [--json]  Confirm all session bindings are cleared, even with no accounts; selection and pause state stay unchanged. Run on the Home; a Remote Link Child names the Home and sends no request.
pool <provider> [--strategy NAME] [--sticky N] [--json]
quota [provider] [--refresh] [--json]
diagnostics <provider> [--json]
low-quota-events [--limit N] [--json]
failover openai [status|<0-20>] [--json]
priority <provider> <id|alias|main> [first|earlier|normal|later|last|-100..100|reset]  Selection order; omit the value to read it.
remove <provider> <id|alias|main> --yes  Remove a stored account or key after an existence check.
add-key <provider> [--label <label>]  Add a key read only from piped stdin.
login/reauth/code/cancel  Run browser or manual-code auth from a headless shell.
reset-credits <id|main> [--confirm-account] [--json]  Consultez les crédits de réinitialisation Codex.
grok-reset-coupons [<id>] [--json]  Consultez les coupons de réinitialisation Grok.
import <provider> --format <format> (--file <path>|--stdin)  Import credentials from a named external format.
import-orca --source <dir> --registry <file> [--apply]  Preview or apply imports from Orca-managed Codex homes.
main <doctor|list|register|add|reauth|switch|recover>  Manage the Codex App login the pool calls 'main'.
Switching the active account takes effect immediately; running threads move on their next request, and in-flight requests keep the account they captured.
A selection-order change applies from the next unbound request and never moves a bound thread.
```

Les sous-commandes nécessitent que le proxy soit en cours d'exécution et résolvent automatiquement son port d'exécution enregistré, sauf `import-orca` : l'aperçu est purement local, et `import-orca --apply` exige que le proxy soit arrêté. Les commandes `agy` gèrent des profils locaux et ne nécessitent pas de proxy en cours d'exécution, sauf `agy status`.
Les opérations réussies se terminent 0. Une utilisation invalide ou un fournisseur inconnu renvoient 2 dans toutes les sous-commandes ;
avec `--json`, le refus est un objet JSON unique sur stdout. Un identifiant de compte ou de clé inconnu renvoie 4, et un proxy inaccessible ou un échec API renvoient normalement 1. Pour `reset-affinity`, HTTP 404 renvoie 4 et HTTP 409 renvoie 5 ; les autres échecs API et les résultats non confirmés renvoient 1. Les champs d'informations d'identification sont affichés exactement comme la gestion API
les renvoie (y compris son masquage) ; Les clés API brutes et les jetons OAuth ne sont jamais restitués. Affichage
les commodités sont synthétisées côté client, comme dans le tableau de bord : `main` désigne la connexion
Codex App du groupe de comptes `openai`, les comptes OAuth sans adresse e-mail apparaissent sous la forme `Account N`,
et la colonne plan/label recouvre le plan, l'e-mail masqué, l'étiquette et la clé masquée.

`--json` les lignes de compte utilisent cette forme courante (les champs facultatifs sont omis lorsqu'ils ne sont pas disponibles) :

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "masked": "sk-ab****wxyz",
  "priority": 0,
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

### `ocx account list [provider] [--json] [--all]`

Les comptes ChatGPT enregistrés dans le pool restent consultables sur les hôtes sans répertoire
Codex natif, y compris dans le tableau de bord et lors de l'actualisation des comptes. Cette consultation
ne crée pas de répertoire Codex et ne déconnecte pas le compte principal natif. Désactiver l'intégration
du client Codex ne désactive pas l'observation du quota d'une connexion native existante. Un chemin
`CODEX_HOME` explicite invalide continue de produire une erreur de configuration. Un stockage
`OPENCODEX_HOME` non sûr produit une erreur même si le répertoire Codex natif est absent. La résolution
du chemin Codex par défaut renvoie également une erreur s'il désigne un fichier, un lien symbolique
dont la cible n'existe pas, ou si son répertoire parent ne peut pas être traversé.

Sans fournisseur, répertorie le groupe de comptes Codex, les comptes OAuth et les groupes de clés API configurés. Les fournisseurs vides
sont ignorés à moins que `--all` soit présent. Avec un fournisseur, répertorie uniquement cette famille d’informations d’identification.
La sortie destinée aux utilisateurs utilise `PROVIDER TYPE ID PLAN/LABEL PRIORITY STATUS` ; une ligne Codex sélectionnée manuellement porte la mention
`selected`. `PRIORITY` est l'ordre de sélection Codex signé (`0` lorsqu'il n'est pas défini) et affiche `-` pour les lignes
où l'ordre ne s'applique pas, comme les comptes OAuth et les clés API. Avec au moins deux comptes Kiro, une erreur 429 peut entraîner un nouvel essai sur un autre compte admissible.
La préférence avant envoi suit le réglage du fournisseur, puis le réglage global `oauthAccountFailover.enabled`. Elle ne commande pas la reprise après un 429. `ocx account login kiro` ajoute les comptes au pool un par un. Un résultat vide est toujours un succès.

Pour Kiro, les refus de débit, de quota mensuel confirmé et de suspension confirmée peuvent changer de compte avant toute sortie. Le quota mensuel exclut seulement ce compte jusqu’à la réinitialisation ou l’expiration des données ; une réponse terminée du même compte efface un ancien verdict. Le réglage du fournisseur prime sur le réglage global pour la préférence proactive, sans désactiver la rotation réactive.
Kiro peut choisir `least-loaded` pour placer les requêtes de façon proactive lorsque `pool.kernel` et la préférence proactive sont activés. `maxConcurrentPerAccount` (1–100) crée une file bornée par compte et par processus : un compte sélectionné saturé attend au plus 250 ms, puis renvoie 503 `account_capacity` avec `Retry-After: 1`. Cette limite ne déplace pas la requête vers un autre compte.

`ocx account list kiro` affiche `not-auto-selected(<raison>)` pour un compte exclu de la sélection automatique. Le JSON contient `autoSelectable` et, si la valeur est fausse, un `skipReason` fermé (`paused`, `needs_reauth`, `suspended`, `cooldown` ou `quota_exhausted`). Un compte actif unique peut encore servir. Les crédits `providerCredits` sont mesurés par `meteringEvent` : la dernière valeur d'une réponse est retenue et les envois facturés séparément sont additionnés, sans estimation à partir des jetons.

`--json` renvoie :

```text
{ accounts: AccountRow[], notes: string[] }
```

### `ocx account current <provider> [--json]`

Affiche le compte ou la clé actif. Un pool Codex sans code PIN manuel signale la priorité
sélection automatique : le niveau éligible le plus prioritaire est choisi et le compte le moins utilisé
au sein de ce niveau est sélectionné sous routage de quota ; une autre famille sans rapports d'accréditation actifs
cet état et quitte toujours 0. `--json` renvoie :

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

### `ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]`

`auto` efface la sélection manuelle pour que le pool place à nouveau le travail selon sa propre stratégie — sauf si un compte Codex porte littéralement l'id `auto`, qui l'emporte par correspondance exacte d'id ; `ocx account clear <provider>` rétablit toujours la sélection automatique. Un compte Codex peut être désigné par l'alias défini avec `ocx account alias` au lieu de son id ; cela vaut aussi pour `priority`, `pause`, `resume`, `clear-cooldown`, `remove` et `alias`. Pour les comptes Codex, `auto`, `main` et `__main__` sont réservés sans distinction de casse et ne peuvent pas être attribués comme alias. Les noms affichés des comptes OAuth et des clés API conservent leurs règles existantes.

Sélectionne un compte Codex, un compte OAuth ou une clé API existant. Pour `openai`, `main` sélectionne la
connexion Codex App. Une sélection en mode Codex Pool efface l'affinité et s'applique à la requête suivante,
y compris si elle provient d'une tâche visible existante. Les liaisons des requêtes avec un identifiant de session (y compris les tours habituels de Codex CLI et App et les sous-agents), ou des requêtes sans session ancrées sur leur parent immédiat, peuvent survivre à un redémarrage normal du proxy jusqu’à 24 heures d’inactivité, si l’enregistrement final de l’affinité à l’arrêt réussit. Les chaînes sans session plus profondes et les liaisons à la connexion principale de Codex App restent en mémoire uniquement et sont réattribuées après le redémarrage ; une expulsion, la suppression du compte, une reconnexion, un plantage ou une réinitialisation de l’affinité peuvent laisser une tâche non liée, tandis que les demandes en cours conservent leur compte capturé. Cela contrôle uniquement le routage du pool ;
Le mode direct continue d’utiliser les informations d’identification principales de l’appelant. Commutation proactive basée sur l'utilisation,
401/403 réauthentification, 429/retry-after temps de recharge, exclusion et pré-sortie 429/402 échec
la récupération peut sélectionner ultérieurement un autre compte Pool éligible. Ces chemins de récupération restent actifs lorsque
la commutation basée sur l'utilisation est désactivée. OpenCodex rejoue la conversation après un changement de compte, mais le
Le cache d'invites côté fournisseur peut être froid. Un fournisseur inconnu renvoie 2, un identifiant inconnu 4.
Sur une connexion **401/403**, App efface l'affinité locale de processus de ce compte et nécessite une réauthentification.
Sur un **429**, opencodex respecte `Retry-After`, démarre la temporisation du compte, efface l'affinité et peut
faire basculer la requête vers un autre compte de pool admissible. Ces transitions en cas d’échec restent actives avec
`autoSwitchThreshold: 0` ; ce paramètre désactive uniquement le basculement proactif fondé sur l’utilisation.
`--json` renvoie :

```text
{ ok: true, provider, type, activeId }
```

### `ocx account pause|resume anthropic <id|alias> [--json]`

La commande CLI suspend ou reprend un compte Anthropic OAuth par id ou alias unique (correspondance exacte, puis sans distinction de casse). Utilise `PUT /api/oauth/accounts/pause` avec `{ provider: "anthropic", accountId, paused }`, également utilisé par le tableau de bord. L’état `paused` est enregistré dans le compte et exposé par `GET /api/oauth/accounts`. La suspension s’applique même si le pool proactif est désactivé : le compte est exclu de la sélection, des affinités et des successeurs 429. Si tous les comptes sont suspendus, les requêtes renvoient 403 jusqu’à une reprise. Les requêtes déjà envoyées continuent ; les identifiants et l’état de santé sont conservés. La suspension survit au redémarrage et à une nouvelle connexion, et disparaît avec la suppression du compte. Les seuils individuels ne font pas partie de cette commande.

### `ocx account clear <provider> [--json]`

Efface la sélection manuelle du compte Codex sans résoudre d'id de compte, donc fonctionne même lorsqu'un compte s'appelle littéralement `auto`. Pools Codex uniquement ; les autres types de fournisseur n'ont pas de sélection automatique à rétablir.

### `ocx account clear-cooldown <openai|anthropic> <id|alias|main> [--json]`

Supprime un délai d'échec local au processus sans modifier les identifiants enregistrés. Utilisez
`openai` pour un compte du pool Codex ou `anthropic` pour un compte OAuth Anthropic ; les autres
fournisseurs sont refusés. Les deux formes acceptent un id de compte ou un alias unique, tandis que
`main` est réservé au pool Codex.

```bash
ocx account clear-cooldown anthropic <id-or-alias>
```

La commande réussit même sans délai actif, avec `cleared: false` dans le JSON. La suppression d'un
délai Anthropic avance aussi la génération du compte afin qu'une ancienne sonde de quota ne puisse
pas rétablir l'état supprimé ni publier une éligibilité périmée.

### `ocx account refresh <provider> [--json]`

Pour le groupe de comptes Codex, utilisez `ocx account refresh openai [--json]`. Cette commande force l'actualisation des quotas de compte et
impressions disponibles weekly/monthly pourcentages et temps de réinitialisation ; les données de quota manquantes sont signalées comme
inconnu, pas 0%. Son enveloppe JSON est `{ accounts: AccountRow[] }`, avec `quota` sur chaque Codex ligne.

Pour les fournisseurs de clés OAuth et API, cette actualisation forcée du point de terminaison du rapport de quota du fournisseur ; ce n'est pas un
reconnexion du jeton ou relecture simple de la liste des comptes. `--json` renvoie
`{ provider, report: ProviderQuotaReport | null }`. Un fournisseur sans quota pris en charge imprime le rapport
`no quota report available for <provider>` et renvoie 0. Un fournisseur inconnu renvoie 2 ; les échecs de l’API de gestion
renvoient 1 ; une sonde de quota en amont qui échoue ou expire produit plutôt un rapport nul ou périmé
(code 0), conformément aux barres de quota du tableau de bord.

### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

Contrôle le seuil du pool Codex `openai` ou enregistre celui d’un pool OAuth générique. `on` enregistre 80 %, `off` 0 % et `threshold <n>` accepte les entiers de 0 à 100. Les fournisseurs à clé API et les valeurs invalides sont refusés.

Pour OAuth générique, enregistrer un seuil ne modifie ni la préférence proactive ni le basculement après une erreur 429. Seul `fill-first` utilise ce seuil, avec `pool.kernel` actif (par défaut), la sélection proactive activée et au moins deux comptes non suspendus ne nécessitant pas de réauthentification. Le réglage `oauthAccountFailover.enabled` du fournisseur prime sur le réglage global. Sans l’un ni l’autre, la sélection proactive est désactivée. Le seuil par défaut est de 80 %. Un `0` explicite désactive le basculement lié à l’utilisation. Une utilisation inconnue ne suffit pas à le déclencher.

`status` et les modifications renvoient les valeurs confirmées par le serveur. En `--json`, `poolEnabled` est la valeur enregistrée pour le fournisseur (`null` indique un héritage). `inert: false` indique que le noyau est actif, `true` qu’il est désactivé et `null` que son état est inconnu. `enabled` vaut vrai uniquement si le seuil `autoSwitchThreshold` enregistré est positif et que `inert: false`. Sans seuil enregistré (`null`), `enabled: false` reste compatible avec les 80 % par défaut de `fill-first`. Ces champs ne disent pas si la requête en cours a utilisé le seuil.

```text
openai: { provider, autoSwitchThreshold: number, enabled: boolean }
generic OAuth: { provider, autoSwitchThreshold: number | null, enabled: boolean, poolEnabled: boolean | null, inert: boolean | null }
```

### `ocx account auto-switch anthropic … --account <id>`

Pour Anthropic OAuth, `ocx account auto-switch anthropic threshold 90 --account <id>` enregistre un entier de 0 à 100. `off --account <id>` vaut 0, `on --account <id>` vaut 80, `inherit --account <id>` rétablit l’héritage et `status --account <id>` lit sans écrire ; `--json` est disponible. La carte propose le même réglage. Une valeur absente/null hérite de `anthropicAccountPool.autoSwitchThreshold` (80 par défaut) ; 0 désactive seulement le basculement selon l’utilisation de ce compte. Le réglage survit au redémarrage et à la reconnexion, et disparaît avec le compte. Les priorités manuelle/affinité, les replis en cas de quota inconnu ou de comptes épuisés et les routes de modèles restent inchangés. Les seuils sont inactifs si le pool est désactivé ; pause et reprise après 429 restent actives.

### `ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]`

Lit ou définit l’ordre de sélection d’un compte du groupe Codex : **une priorité plus élevée est utilisée plus tôt**.
La valeur par défaut est `0` et la plage va de `-100` à `100`. Seul le groupe Codex `openai` peut être ordonné ;
les autres fournisseurs renvoient le code de sortie `2`. `main` cible la connexion Codex Desktop, ordonnée comme
n’importe quel autre compte du groupe : `ocx account priority openai main last` permet de la conserver comme réserve.

Les mots prédéfinis remplacent les petits entiers : `first` est `+2`, `earlier` est `+1`, `normal` est `0`,
`later` est `-1` et `last` est `-2`. `reset` ramène le compte à sa valeur par défaut et supprime ses
entrée. **L'omission de la valeur lit** la commande actuelle au lieu d'en écrire une.La commande sélectionne les comptes considérés en premier et non ceux qui sont utilisables : la sélection s'effectue toujours parmi
comptes éligibles, en prenant le niveau de commande le plus élevé qui dispose encore d'une marge de quota et en laissant
`accountPoolStrategy` pour choisir à l'intérieur. La pause, le temps de recharge et la réauthentification ne sont pas affectés.
Les modifications s'appliquent à partir de la **prochaine requête non liée**, et pas seulement à partir des sessions nouvellement démarrées : mouvements de préemption
une demande non liée augmente dès qu'un ordre supérieur retrouve de la marge. Les fils déjà liés à un compte
le conservent normalement jusqu’à ce que ce compte soit vidé ; un échec de réauthentification ou un temps de recharge du quota libère encore la liaison avant cela. Une séquence de défaillances transitoires (5xx et autres échecs hors quota atteignant `upstreamFailoverThreshold`, 3 par défaut) ne supprime pas une liaison active : la requête est servie par un autre compte, puis le fil y revient dès que le sien sert à nouveau ; si le compte échoue encore après 10 minutes, la liaison est libérée normalement. Toute écriture acceptée publie également un manuel
épingle "utiliser ce compte maintenant", sur le compte qui le détenait, y compris une écriture qui stocke le
commander un compte déjà possédé — c'est le seul moyen d'effacer un code PIN tout en conservant le compte
qui est actuellement sélectionné. (La compensation du compte actif via la gestion API libère un
épingle également, mais il supprime cette sélection avec elle.) Un proxy inaccessible renvoie 1, un
identifiant de compte inconnu 4 et une valeur en dehors de l’ensemble accepté 2. `--json` renvoie :

```text
{ ok: true, provider, id, priority: number, preset: string | null }
```

### `ocx account login|reauth|code|cancel ...`

Exécutez l’authentification du compte dans un navigateur ou avec un code manuel depuis un shell sans interface graphique. Consultez `ocx account --help` pour la syntaxe propre au fournisseur. Si la connexion Codex est enregistrée mais que sa validation ou l’actualisation du catalogue reste en attente, les modes texte et `--json` se terminent avec le code 1. La connexion enregistrée reste visible : ne recommencez pas l’authentification pour cette seule raison. En mode texte, un catalogue en attente entraîne une indication `ocx sync` sur stderr. Avec `--json`, stdout reste analysable et conserve les indicateurs d’attente, sans avertissement textuel.

### `ocx account remove <provider> <id|alias|main> --yes [--json]`

Cette suppression gardée et non interactive nécessite `--yes`. Avant de supprimer, il vérifie que l'identifiant
existe; un identifiant manquant quitte 4 sans envoyer DELETE. La connexion principale Codex App ne peut pas être supprimée, donc
`remove openai main --yes` est refusé. Après suppression, la famille est relue : suppression de l'épinglé
Le compte Codex efface le code PIN et revient à la sélection automatique ; OAuth promeut le premier reste
compte ou ne déclare aucun ; Les pools de clés API promeuvent la première clé restante ou n'en signalent aucune. `--json`
Les formes de réussite et d’échec sont :

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null, catalogRefreshPending?: boolean }
{ error: string } // stderr, exit 1
{ ok: false, code: "invalid_arguments" | "account_not_found", error: string } // stdout, exit 2 / 4
```

`catalogRefreshPending` est présent sur les suppressions Codex uniquement. Lorsqu'il est `true`, la suppression du compte est
déjà enregistré; la sortie humaine imprime des conseils de récupération génériques `ocx sync` sur stderr et quitte toujours 0.
Les enveloppes de retrait de compte OAuth et de clé API n'obtiennent pas ce champ.

### `ocx account add-key <provider> [--label <label>] [--json]`

Ajoute et active une clé pour un fournisseur de clés API. La clé est lue uniquement à partir de non-TTY piped/redirected
entrée standard ; entrée interactive TTY, entrée vide et fournisseurs OAuth/Codex renvoient 2, les échecs API 1. La clé est
jamais répercuté, y compris lorsqu'il apparaît à l'intérieur d'une étiquette. Préférez un gestionnaire de secrets ou une chaîne ici :

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json` renvoie `{ ok: true, id: string | null, label?: string }` et n'inclut jamais la clé.

### `ocx account reset-credits <id|main> [--confirm-account] [--json]`

Consultez les crédits de réinitialisation Codex. Un jeton administrateur suffit pour la consultation.

```bash
ocx account reset-credits main --confirm-account --json
```

Pour utiliser un crédit, ouvrez **Reset Credits** pour ce compte dans le tableau de bord OCX.

### `ocx account grok-reset-coupons [<account-id>] [--json]`

Consultez les coupons de réinitialisation Grok. Un jeton administrateur suffit pour la consultation.

```bash
ocx account grok-reset-coupons
ocx account grok-reset-coupons acc_xai_01 --json
```

Pour utiliser un coupon, ouvrez **Providers > xAI Grok > Accounts** dans le tableau de bord OCX et sélectionnez le badge en forme de ticket du compte.

### `ocx account main <subcommand>`

Gérez les profils de connexion principale natifs nommés Codex sans modifier le routage du groupe de comptes OpenCodex :

```text
ocx account main doctor [--json]
ocx account main list [--json]
ocx account main register [label] [--json]
ocx account main add [label]
ocx account main reauth --device [--no-wait] [--json]
ocx account main reauth status --flow <id> [--json]
ocx account main reauth cancel --flow <id> [--json]
ocx account main switch <profile-id-or-label> --yes [--json]
ocx account main recover [--rollback --yes] [--json]
```

En cas de succès, `ocx account main reauth --device --no-wait --json` écrit un seul objet JSON sur stdout, sans la ligne destinée à la lecture humaine `follow up:`. Utilisez son `flowId` avec `ocx account main reauth status --flow <id> --json` pour suivre la progression.

Chaque commande de mutation rapporte le `CODEX_HOME` effectif canonique renvoyé par le proxy en cours d'exécution.
Ce chemin peut différer du `CODEX_HOME` de l'appelant ; les commandes qui prennent en charge JSON exposent le même
valeur comme `effectiveCodexHome`.

La version 1 prend en charge l'authentification Codex basée sur les fichiers, chiffre les profils stockés avec AES-256-GCM et
conserve la clé de chiffrement dans le magasin d’informations d’identification du système d’exploitation. `add` met en scène l'officiel Codex
flux de connexion avant d’importer les informations d’identification résultantes. Fermez Codex avant de changer de profil ; un
un changement réussi préserve les tâches locales et l'historique, puis nécessite le redémarrage de Codex. Utiliser
`doctor` pour inspecter l'état du profil et `recover` pour terminer ou annuler une transition interrompue.
`switch` accepte soit l'ID du profil, soit son étiquette.

La matrice de récupération v1 couvre un processus OpenCodex sortant après qu'un fichier de transaction ait été
publié par renommer. Il ne revendique pas la durabilité en cas de crash du système d'exploitation ou du noyau ou d'une mise sous tension soudaine.
perte : `atomicWriteFileAsync()` ne `fsync` ni le fichier ni son répertoire parent.

Le coffre-fort chiffré, le journal de bascule, le marqueur de récupération et la quarantaine du journal résident
dans le répertoire canonique `<real CODEX_HOME>/.opencodex-native-main-profiles`. Toutes les instances OpenCodex
qui partagent ce répertoire Codex observent ainsi un propriétaire et un état de récupération uniques. La préparation
des identifiants en clair reste isolée sous chaque répertoire `<OPENCODEX_HOME>/native-main-profile-staging`.

Avant d’autoriser le trafic natif principal ou la récupération du journal, le propriétaire pour la durée de vie du
processus acquiert la revendication exclusive sur les identifiants et ne supprime que les résidus exacts de plantage
`auth.json.ocx.<pid>.<sequence>.tmp`. Chaque candidat doit rester un fichier ordinaire à lien unique sous le
`CODEX_HOME` canonique inchangé ; il est tronqué, vidé sur disque, puis dissocié. Toute substitution de lien ou de
point d’analyse, toute modification d’identité ou toute autre ambiguïté maintient le trafic natif principal fermé,
tandis que les noms seulement ressemblants ne sont jamais supprimés automatiquement. Cette protection couvre les
plantages coopératifs d’OpenCodex, pas un processus malveillant déjà exécuté par le même utilisateur du système.
Cet utilisateur et le système de fichiers contenant `CODEX_HOME` restent donc des éléments de confiance, et la
troncature ne garantit aucun effacement physique sur un stockage à copie sur écriture, dans des instantanés ou sur SSD.

Aperçu des builds utilisés `<OPENCODEX_HOME>/native-main-profiles`. Cette mise en page n'est jamais importée silencieusement.
Si `doctor` signale l’état du profil hérité, arrêtez tous les proxy OpenCodex partageant le même `CODEX_HOME`.
Ensuite, sauvegardez et déplacez les `*.vault.json`, `*.journal.json`, le marqueur de récupération et tout autre marqueur correspondant.
fichier journal-quarantaine référencé ensemble dans le répertoire canonique tout en préservant le propriétaire uniquement
autorisations, ou supprimez l'ancien jeu d'aperçus et exécutez à nouveau `ocx account main register`. Ne choisissez pas
entre plusieurs anciennes racines ou exécutez les deux mises en page pendant qu'un proxy de partage est actif.
Sous Windows, l'état d'aperçu saisi par l'ancienne identité d'accueil pliée en casse doit être réinitialisé plutôt que
déplacé car son AAD chiffré et l'identité du trousseau de clés du système d'exploitation ne sont intentionnellement pas réutilisés.

## Modèles

### `ocx models [subcommand]` · `ocx model <subcommand>`

`ocx model` est un alias de `ocx models`. Sans sous-commande, liste les ID enregistrés et connus du routeur, notamment les modèles du registre, les modèles personnalisés et le cache de découverte de ce processus CLI. Le cache d’un nouveau processus peut être vide : ce n’est pas le catalogue du proxy actif. Certains anciens fournisseurs à clé conservent les modèles du registre après un changement de destination. `--provider` filtre un fournisseur configuré et `--json` renvoie le modèle
métadonnées. `live` lit le catalogue en cours d'exécution ; `add`, `edit`, `remove` et `list-custom` gèrent le manuel
entrées de catalogue ; `enable`, `disable` et `provider` contrôlent la visibilité ; `selected` contrôle un
liste d'autorisation des fournisseurs ; `context` contrôle les plafonds de contexte du fournisseur ; et `shadow` gère l'arrière-plan
interception d'appel fantôme.

Le champ `reasoningEfforts` apparaît uniquement avec `--json`. La valeur `null` signifie que la liste est inconnue ou n’a pas été consultée, notamment si sa vérification nécessiterait d’ouvrir le trousseau du système. Le tableau vide `[]` indique une liste explicitement vide ou un effort de raisonnement désactivé pour le modèle, par exemple par `noReasoningModels`. Utilisez `ocx models live` pour consulter le catalogue du proxy actif.

`add` et `remove` enregistrent localement par défaut ; `--live` modifie le proxy actif. Sans proxy, un enregistrement local `--json` renvoie `sync.status: "not-attempted"`, `needsSync: true` et le code 0. Une synchronisation tentée mais échouée conserve la sauvegarde et renvoie un code non nul. `list-custom` reste local. `display-name` prend l’ID amont brut ; `order` prend les IDs publics du sélecteur. Voir les contraintes de permutation complète, de préfixe featured et de réinitialisation native dans le [guide anglais](/reference/cli/providers-accounts/#display-names-and-picker-identities).

| Sous-commande | Drapeaux pris en charge | Actions |
| --- | --- | --- |
| `list` (par défaut) | `--provider <name>`, `--json` | Liste les modèles locaux enregistrés et connus du routeur. |
| `live` | `--provider <name>`, `--json` | Lisez le catalogue en cours d'exécution, y compris les modèles découverts lors de l'exécution. Les lignes sont marquées `native`/`routed`, `custom` et `enabled`/`disabled`. |
| `add <provider> <modelId>` | `--display-name <name>`, `--context-window <tokens>`, `--modalities <text,image,audio>`, `--live`, `--json` | Enregistre un modèle personnalisé localement, ou sur le proxy actif avec `--live`. |
| `edit <custom-id>` | `--model-id <id>`, `--display-name <name\|->`, `--context-window <tokens\|0>`, `--modalities <text,image,audio\|->`, `--json` | Modifiez un modèle personnalisé. `-` libère un champ ; `0` efface la fenêtre contextuelle. |
| `remove <custom-id\|provider/modelId>` | `--yes`, `--live`, `--json` | Supprime un modèle personnalisé ; `--live` ou `--json` exige `--yes`. |
| `list-custom` | `--json` | Affichez tous les modèles personnalisés avec le `custom-id` que prennent les autres sous-commandes. |
| `enable <provider/model\|native-model>` | `--native`, `--json` | Rendre un modèle visible à Codex. |
| `disable <provider/model\|native-model>` | `--native`, `--json` | Masquez un modèle de Codex. |
| `provider <name> <on\|off>` | `--json` | Activez ou désactivez chaque modèle d'un fournisseur en une seule écriture. |
| `selected <provider>` | `--set <id,id...>`, `--clear`, `--json` | Lisez ou remplacez la liste autorisée du modèle de fournisseur. `--clear` supprime la liste blanche afin que chaque modèle soit proposé. |
| `context <status\|value <tokens> [--set-all]\|provider <name> on [--value <tokens>]\|provider <name> off\|all <on\|off>>` | `--json` | Lisez ou définissez la limite de la fenêtre contextuelle, globalement ou par fournisseur. `value <tokens> --set-all` redirige également chaque fournisseur acheminé (comme la bascule du tableau de bord) ; sans cela, la valeur devient uniquement la valeur par défaut. `provider ... on --value <tokens>` définit un plafond explicite pour ce fournisseur uniquement (`--value` est valide avec `on` uniquement). |
| `shadow <status\|set> [model\|-]` | `--enabled <on\|off>`, `--json` | Lisez ou définissez le modèle de remplacement pour les appels d'assistance en arrière-plan de Codex. `-` efface le modèle. `status` signale également `sourceModels`, l'assistant supprime les interceptions du proxy (par défaut : `gpt-6-luna`, `gpt-5.6-luna` ; les clients via 0.144.x ont utilisé `gpt-5.4-mini`, qu'une substitution explicite de `sourceModels` peut restaurer). |

```bash
ocx models live --json                                  # what Codex can actually see right now
ocx models disable anthropic/claude-haiku-4             # hide one routed model
ocx models enable gpt-5.6-sol                           # no slash, so it is treated as native
ocx models provider zenmux off                          # hide a noisy provider wholesale
ocx models selected anthropic --set claude-opus-5,claude-fable-5
ocx models selected anthropic --clear                   # drop the allowlist again
ocx models add deepseek deepseek-v4 --display-name 'DeepSeek V4' --context-window 128000 --modalities text,image
ocx models list-custom --json                           # read the custom-id for edit/remove
ocx models remove deepseek/deepseek-v4 --yes
```

Un sélecteur de modèle avec une barre oblique est routé (`anthropic/claude-opus-5`) ; un identifiant nu est traité
comme un modèle OpenAI natif. L’option `--native` n’est donc nécessaire que pour forcer cette interprétation pour
un identifiant qui semblerait autrement routé.

`--modalities` accepte uniquement `text`, `image` et `audio`. Codex analyse ce champ comme une énumération fermée
et rejette un catalogue entier contenant toute autre valeur, donc `add`, `edit`, et la gestion API
tous refusent la mauvaise valeur plutôt que de stocker quelque chose que le rédacteur du catalogue devrait retirer plus tard
(#759).


La protection du compte principal utilise deux seuils indépendants, court et long, de 98 % par défaut : des entiers de 80 à 100 avec `short <= long`. Chaque fenêtre peut bloquer seule. Après son réinitialisation connue, elle cesse de bloquer et demande une nouvelle lecture ; sans date connue, le blocage observé reste jusqu'à de nouvelles données. `use-remaining` pour `__main__` et les crédits disponibles autorisés après la limite contournent le verrou. La carte principale permet de déverrouiller temporairement une fenêtre pour l'utiliser jusqu'à 100 % ; utilisez aussi `PUT /api/settings` avec `codexMainAccountHardLockUnlock` ou `codexMainAccountHardLockResume`, ou `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short` (valeurs `short`, `long`, `both`, envoyées seules). Modifiez les seuils dans la carte ou avec `--main-account-hard-lock-short N` et `--main-account-hard-lock-long N`. Le déverrouillage prend fin à la réinitialisation de la fenêtre, au changement de connexion principale, à l'observation d'une autre réinitialisation ou au redémarrage d'OpenCodex ; sans date connue, il dure au plus une fenêtre. À 100 %, Codex Desktop désactive Envoyer pour tous les modèles. Les réglages invalides figurent dans les diagnostics de démarrage et `mainAccountHardLock.configIssues`.
