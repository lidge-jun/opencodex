# Politiques de clés API : usage détaillé, budgets, cycle de vie

Statut : implémenté sur la branche `codex/api-key-policies`, pas encore fusionné dans `dev`.

## Contexte

Une clé `ocx_data_…` donnée à un tiers ne se pilote aujourd'hui que par son nom et par un
périmètre (`allowedProviders`, `allowedModels`) que l'interface n'affiche pas. Le détail d'une
clé ne montre que des nombres de requêtes. Il n'existe ni budget, ni désactivation, ni expiration.

Ce qui existe déjà et que cette unité réutilise :

- le périmètre par clé, évalué sur la destination résolue (`src/server/admission-model-scope.ts`)
  à chaque point où une route devient concrète, y compris les cibles de combo ;
- l'attribution de chaque ligne de `usage.jsonl` à sa clé (`apiKeyId`, `admissionKind`) ;
- l'agrégat filtré `/api/usage?apiKeyId=…` (tokens, coût estimé, détail par modèle) ;
- l'estimation de coût par ligne et par tentative (`computeEntryCost` dans `src/usage/summary.ts`).

## Objectifs

1. Voir, pour chaque clé, ses tokens, son coût estimé et sa répartition par modèle.
2. Lister et modifier depuis le dashboard les providers et modèles qu'une clé peut atteindre.
3. Poser des budgets par clé : pour toute la clé, pour un provider ou pour un modèle.
4. Désactiver une clé sans la supprimer, et lui donner une date d'expiration.
5. Permettre au détenteur d'une clé de lire sa propre politique et ses budgets restants.

Hors périmètre de cette unité : limites de débit (requêtes ou tokens par minute), stockage haché
des clés, sélection de la première clé utilisable pour les clients locaux (`apiKeys[0]`).

## Modèle de données

`OcxApiKeyEntry` gagne trois champs optionnels. Une clé sans ces champs se comporte exactement
comme avant.

```ts
interface OcxApiKeyEntry {
  // existant : id, name, key, createdAt, pendingRotation,
  //            allowedProviders, allowedModels, allowMeteredComboTargets
  disabled?: boolean;
  /** Instant ISO 8601 avec Z ou un décalage, à partir duquel la clé n'est plus admise. */
  expiresAt?: string;
  budgets?: OcxApiKeyBudget[];
}

interface OcxApiKeyBudget {
  id: string;                                   // stable, généré par le serveur
  metric: "usd" | "tokens" | "requests";
  limit: number;                                // > 0 ; entier pour tokens et requests
  period: "day" | "week" | "month" | "total";
  provider?: string;                            // absent : tous les providers
  model?: string;                               // absent : tous les modèles
}
```

Règles de validation (schéma de config et API de gestion) :

- au plus 32 budgets par clé, identifiants uniques ;
- `model` suit la grammaire de `allowedModels` : un id nu ou `provider/model` ;
- comme pour le périmètre, un champ de permission endommagé dans `config.json` n'est pas ignoré
  silencieusement : l'entrée de clé est rejetée, ce qui coupe le client au lieu de l'élargir.

## Sémantique

### Statut d'une clé

| Statut | Condition | Effet |
|---|---|---|
| `active` | ni désactivée ni expirée | admise |
| `disabled` | `disabled === true` | refusée comme une clé inconnue (401) |
| `expired` | `expiresAt <= maintenant` | refusée comme une clé inconnue (401) |

Le refus a lieu dans `resolveDataPlaneAdmissionSecret`, que toutes les surfaces du plan de
données partagent (Responses, Chat, Messages, Gemini, Ollama, images, audio, vidéo, search, live,
Remote Link, `/v1/usage`). La clé en rotation suit le statut de son entrée.

### Périodes

Les périodes sont calendaires et en UTC : jour UTC, semaine ISO commençant le lundi, mois civil.
`total` couvre toute l'histoire connue de la clé. La date de réinitialisation affichée est le début
de la période suivante.

### Mesures

| Mesure | Ce qui est compté |
|---|---|
| `requests` | requêtes finalisées avec un statut < 400 |
| `tokens` | total affiché par les dashboards (`usageDisplayTotalTokens` : entrée + sortie) |
| `usd` | coût estimé (`computeEntryCost`), tentative par tentative pour un combo |

Une requête dont le prix est inconnu compte 0 $ et incrémente un compteur `unpricedRequests`
affiché à côté du budget.

### Correspondance d'un budget

Un budget s'applique à une destination quand son `provider` (s'il est posé) correspond au provider
de la destination, et que son `model` (s'il est posé) correspond à l'id nu du modèle ou à la forme
`provider/model`. Les providers sont comparés après `baseProviderLabel`, sans casse. La consommation
d'une requête est imputée au provider et au modèle de la ligne de log, ou de chaque tentative pour
un combo.

### Application

Un budget est épuisé quand sa consommation de la période atteint sa limite. La limite est souple :
des requêtes déjà en cours peuvent la dépasser légèrement, comme dans LiteLLM.

Les destinations couvertes par un budget épuisé sont ajoutées au périmètre de la clé comme des
exclusions. Toutes les vérifications de périmètre existantes les appliquent donc : route directe,
alias, cible de combo (le combo passe à la cible suivante), fallback, compaction, sauts internes
(advisor, sous-agents) et surfaces sans routeur. Un budget sans `provider` ni `model` exclut tout.

Le refus garde le statut 403 et le type `model_not_allowed_for_key` pour que les clients et la
logique de combo existants le traitent comme un refus de périmètre. Il ajoute :

```json
{ "error": { "type": "model_not_allowed_for_key", "code": "key_budget_exceeded",
  "message": "API key budget exhausted for model X until 2027-01-01T00:00:00.000Z",
  "model": "X", "resets_at": 1798761600 } }
```

`resets_at` est en secondes epoch, comme dans l'enveloppe `usage_limit_reached`. Il indique quand
la destination rouvre : la réinitialisation la plus tardive parmi les budgets épuisés qui la
couvrent, et il est absent si l'un d'eux est un budget `total`. Le 403 évite les boucles de
nouvelle tentative qu'un 429 déclencherait chez Codex et les SDK.

Un combo dont toutes les cibles sont fermées répond avec le refus de la cible qui rouvre le plus
tôt parmi celles qu'un budget a fermées, avec son `resets_at`. Une cible fermée par un budget
`total` ne décide que si aucune autre cible ne rouvre. Un combo dont aucune cible n'est fermée
par un budget reçoit un refus de périmètre simple, sans `code` ni `resets_at`.

`/v1/models`, le catalogue Gemini (liste, `GET /v1beta/models/{model}`, `:countTokens`) et Ollama
`/api/tags` et `/api/show` continuent de lister le périmètre statique de la clé : un modèle dont le
budget est épuisé reste visible, et seule la génération reçoit le refus ci-dessus.

## Comptabilité

`usage.jsonl` peut être compacté (`usageLedgerMaxBytes`) et ses index SQLite en dérivent. Un budget
calculé à partir d'eux pourrait donc retomber à zéro. Les budgets ont leur propre stockage durable,
`api-key-budgets.sqlite` dans le répertoire de config (fichier privé 0600, enregistré pour la
désinstallation) :

- `usage_days(key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests)`,
  clé primaire sur les quatre premières colonnes, incrémentée par UPSERT ;
- `import_days`, de même forme que `usage_days`, table de transit de l'import historique ;
- `usage_aliases(key_id, budget_id, from_provider, from_model, to_provider, to_model)`, les
  anciennes identités des budgets qu'une migration a déplacés ;
- `meta` : version de schéma, état et offset de l'import historique.

Le fichier est créé la première fois qu'une clé ayant des budgets est lue : `GET`, `POST` ou
`PATCH /api/keys`, ou admission d'une requête. À sa création, l'offset courant
de `usage.jsonl` est relevé de façon synchrone. Les lignes antérieures sont importées par une
lecture coopérative dans une table de transit, fusionnée en une transaction à la fin. Toutes les
lignes écrites après la création passent par le hook de finalisation de `request-log.ts`. Les
deux ensembles sont disjoints, donc rien n'est compté deux fois. Un import interrompu par un arrêt
est repris depuis zéro au démarrage suivant. Si le ledger change d'identité pendant l'import,
l'import est marqué incomplet et l'interface le signale. Il l'est aussi quand une ligne antérieure à
l'offset n'a pas pu être lue (malformée, invalide ou trop longue) : les lignes lues sont tout de
même comptées.

Une fois le fichier présent, chaque requête d'une clé configurée y est enregistrée, même si sa clé
n'a pas encore de budget : un budget ajouté plus tard part de l'historique réel.

Les migrations d'identifiant de fournisseur et les renommages de modèles du registre déplacent le
`provider` et le `model` des budgets vers leur nouvelle destination. La consommation enregistrée
n'est jamais réécrite. Pour chaque budget déplacé, la migration ajoute dans `usage_aliases` un
alias propre à ce budget, de l'ancien fournisseur (avec tous ses modèles) ou de l'ancien modèle vers
le nouveau. Le budget déplacé continue ainsi de compter les lignes enregistrées sous son ancienne
identité, et les autres budgets de la clé comptent exactement ce qu'ils comptaient avant.
Des alias que la migration n'a pas pu écrire sont gardés et réécrits comme les incréments ci-dessous,
et les budgets de leur clé restent indisponibles jusque-là.

Un modèle virtuel OpenAI (un sélecteur Pro) est envoyé sous son modèle de transport, que ses
tentatives enregistrent. La consommation d'une tentative qui a envoyé le sélecteur choisi par la
ligne est comptée sous ce sélecteur, et seulement sous lui.

Une écriture de consommation qui échoue, ou qui arrive pendant que le stockage ne s'ouvre pas, n'est
pas perdue. Ses incréments sont gardés en mémoire, fusionnés par compartiment, et écrits avant
l'écriture ou la lecture suivante. Tant qu'ils ne sont pas écrits, les budgets de la clé concernée
sont indisponibles et ferment ce qu'ils couvrent. L'écriture est une transaction, donc une reprise
ne compte rien deux fois. Ces incréments ne survivent pas à un redémarrage.

Les états de budget sont mis en cache en mémoire par clé. Chaque enregistrement de la clé met à
jour son cache en place. Le cache est invalidé par une modification de ses budgets, au début de la
période suivante et après 60 secondes. Un état mis en cache pendant que le stockage était illisible
est abandonné.

## API de gestion

- `GET /api/keys` : chaque clé expose aussi `status`, `disabled`, `expiresAt`,
  `allowMeteredComboTargets` et `budgets[]` avec leur état
  (`used`, `unpricedRequests`, `periodStart`, `resetsAt`, `exhausted`). La réponse porte
  `budgetHistory: "complete" | "importing" | "incomplete"` quand le stockage existe.
- `POST /api/keys` : accepte en plus `allowedProviders`, `allowedModels`, `expiresAt`,
  `budgets` et `allowMeteredComboTargets`, appliqués avant la première écriture de la clé.
- `PATCH /api/keys` : accepte en plus `disabled`, `expiresAt` (`null` efface), `budgets`
  (`null` ou `[]` efface) et `allowMeteredComboTargets`. Un champ non envoyé n'est pas modifié.
  Un budget envoyé sans `id` en reçoit un. Les champs d'état lus par `GET` (`used`,
  `unpricedRequests`, `periodStart`, `resetsAt`, `exhausted`, `unavailable`) sont ignorés, donc
  les budgets lus peuvent être renvoyés tels quels. `expiresAt` doit porter `Z` ou un décalage :
  une date seule est refusée (400).

## Plan de données

`GET /v1/key/info`, authentifié par la clé elle-même (`x-opencodex-api-key` ou bearer), renvoie
le nom de la clé, son statut, son expiration, son périmètre et l'état de ses budgets. L'id de la
clé n'est pas exposé. Une requête sans clé configurée reçoit un 401.

## CLI

`ocx access key set <clé>` accepte en plus :

- `--disable` et `--enable` ;
- `--expires <instant ISO|never>` ;
- `--budget <metric>:<limit>/<period>[@<provider/model|model>|@provider=<name>]`, répétable, qui
  remplace la liste ;
- `--clear-budgets`.

`ocx access key get` affiche le statut, l'expiration et l'état des budgets.

## Interface

La page de détail d'une clé (Routage > Clés API > clé) est réorganisée en sections empilées,
dans l'ordre de lecture d'un opérateur :

1. En-tête : nom, badge de statut, actions Renommer, Désactiver ou Réactiver, Supprimer.
2. Consommation : sélecteur de période (7 jours, 30 jours, tout), indicateurs requêtes, tokens et
   coût estimé, tableau par modèle (`/api/usage?apiKeyId=`).
3. Budgets : une ligne par budget avec barre de progression, montant consommé, limite et date de
   réinitialisation, plus un formulaire d'ajout (mesure, limite, période, portée).
4. Accès : modèles (tous, ou une liste choisie dans le catalogue avec recherche), providers,
   autorisation des cibles de combo payantes.
5. Détails : préfixe, création, et une ligne Expiration (aucune ou une date) modifiable sur place.
6. Rotation existante.

Chaque section enregistre sa propre modification par un `PATCH` ciblé. La liste des clés affiche
le statut et, si un budget est posé, la consommation du budget le plus entamé.

## Documentation et structure

- `structure/api-key-policies.md` décrit ces invariants et revendique `src/server/api-key-budgets/`.
- `docs-site` : pas de guide séparé des clés API. Le guide du dashboard
  (`guides/web-dashboard.md`) décrit le détail d'une clé, la référence CLI (`reference/cli/agents.md`)
  les options et le refus, la référence de l'API de gestion les champs et leur forme.

## Tests

- politique pure : statut, périodes, correspondance, validation ;
- stockage : enregistrement, import sans double comptage, reprise d'un import interrompu ;
- admission : clé désactivée ou expirée refusée sur le plan de données ;
- application : exclusion de périmètre, corps du refus, passage au membre suivant d'un combo ;
- API de gestion : POST, PATCH et GET des nouveaux champs ;
- `/v1/key/info` ;
- GUI : rendu du détail, édition des budgets et du périmètre.

