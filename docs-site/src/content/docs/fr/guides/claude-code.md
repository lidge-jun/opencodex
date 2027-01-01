---
title: Claude Code
description: "Utilisez n'importe quel modèle routé depuis Claude Code : opencodex fournit l'API Anthropic Messages et la découverte des modèles de passerelle sur le même port."
---

opencodex sert `POST /v1/messages` (ainsi que count_tokens) parallèlement à `/v1/responses`. Claude Code peut
ainsi utiliser tous les fournisseurs routés, y compris les connexions, les groupes de comptes, le basculement de
clé et les services auxiliaires, sans configuration d'authentification supplémentaire.

## Groupe de comptes OAuth Claude (expérimental)

Vous pouvez vous connecter à plusieurs comptes Claude via le tableau de bord des fournisseurs (`ocx login anthropic` /
ajouter un compte). Par défaut, chaque requête utilise uniquement le compte **actif**.

Un groupe de comptes Claude **expérimental et facultatif** (`anthropicAccountPool.enabled`) ajoute l'affinité de
session et la sélection des nouvelles sessions basée sur l'usage entre ces comptes OAuth. Il ne contrôle **pas** le basculement sur 429 : dès que deux comptes utilisables sont enregistrés, une requête limitée bascule vers un autre compte que l'option soit activée ou non, et cela ne peut pas être désactivé. Pour les **nouvelles**
sessions uniquement, `anthropicAccountPool.strategy` sélectionne un compte éligible : `quota` (par défaut)
conserve le compte actif jusqu'à ce que son utilisation dans la fenêtre définie par
`anthropicAccountPool.quotaWindow` (`five-hour` par défaut, `weekly` ou `max-utilization`) atteigne
`autoSwitchThreshold` (80 par défaut), puis passe au compte le moins utilisé, en privilégiant les comptes encore sous leur propre seuil ; `round-robin`
répartit uniformément les nouvelles sessions non liées entre les candidats encore sous leur `autoSwitchThreshold` effectif dans `quotaWindow` (une utilisation inconnue et un seuil effectif de `0` comptent comme ayant de la marge ; le filtrage privilégie d'abord les comptes qui passent les filtres de fenêtre 5 heures en `weekly` et d'épuisement de modèle, retombe sur les comptes disponibles par fenêtre si le filtre de modèle n'en laisse aucun, puis sur tous les comptes éligibles uniquement si le filtre de fenêtre n'en laisse aucun, avant d'appliquer la préférence de seuil à cet ensemble ; `stickyLimit`, `1` par défaut) ; `fill-first` utilise le compte actif jusqu'à
un délai de récupération, une réauthentification ou le seuil, puis passe au suivant. Cette fonction est
**désactivée par défaut** et reste expérimentale.

Le tableau de bord indique les conditions prévues : des abonnements qui vous appartiennent ou que vous êtes
autorisé à utiliser, le client Claude Code officiel et une personne qui supervise la session. Anthropic n'a pas
approuvé le regroupement automatique de comptes, des comptes d'une même organisation peuvent partager un quota
(un compte de plus n'ajoute alors pas forcément de capacité), et changer de compte ne protège pas contre
l'application des règles du fournisseur. OpenCodex n'envoie aucune requête de maintien à chaud (keep-warm) et,
par défaut, ne rafraîchit pas les jetons Claude et ne lit pas l'usage en arrière-plan : l'usage est lu quand le
tableau de bord, l'app de la barre des menus ou une commande `ocx` le demande. Les seuils sont des préférences
de sélection, pas des plafonds d'usage ou de facturation. Ces indications ne constituent pas un avis juridique ;
consultez les conditions actuelles d'Anthropic.

Comportement lorsque cette option est activée :

- Un **429** en amont place le compte en temporisation selon `Retry-After` lorsqu'il est présent, ou selon un délai de repli,
  et peut faire basculer la requête vers un autre compte admissible, dans les limites prévues. Seul un refus de quota partagé efface ses affinités ; une limitation temporaire les conserve.
- L'affinité survit au redémarrage dans le même répertoire de configuration et la même instance fournisseur (24 heures d'inactivité, 2 000 liaisons au maximum). Le fichier privé ne contient que des empreintes de session et d'identité de connexion, jamais de clé de session brute ni de jeton. Les anciens comptes sans identité persistante restent locaux au processus jusqu'à leur prochaine connexion. Le renouvellement du jeton conserve la liaison ; une nouvelle connexion, la suppression, la pause, une réauthentification requise ou une sélection manuelle pendant l'exécution l'invalident. Un détour temporaire dû à une limitation de débit conserve la liaison initiale.
- Les erreurs de renouvellement du jeton conservent la règle `needsReauth`. Un 403 confirmé lié à un abonnement ou à la facturation du compte peut déclencher un basculement avant la sortie, avec une temporisation selon `Retry-After` ou de dix minutes. Un refus d’autorisation ordinaire reste terminal. Voir la [reprise des comptes](/guides/claude-code/).
- Si chaque compte éligible est en temporisation, le proxy renvoie **429** (et non 401) avec `Retry-After`
  lorsqu'il est connu.
- La récupération, y compris le basculement 429, utilise `quotaWindow` pour classer les comptes de
  remplacement admissibles, sans modifier les limites existantes de temporisation ou de basculement ;
  `round-robin` conserve l'ordre d'anneau simple pour les basculements 429, tandis que le placement de
  nouvelles sessions non liées évalue le `autoSwitchThreshold` effectif de chaque candidat dans `quotaWindow`.

Voir [Configuration](/fr/reference/configuration/providers/#anthropicaccountpool-expérimental).

## Démarrage rapide

```bash
ocx claude
```

`ocx claude` s'assure que le proxy est en cours d'exécution, puis lance Claude Code avec l'environnement câblé :

| Variables | Valeur |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | Uniquement lorsque le proxy exige une clé API ; sinon, elle n'est PAS définie, afin que votre connexion claude.ai (abonnement et connecteurs) reste active |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1` (découverte du sélecteur `/model` natif) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Seuil de compactage du contexte automatique (par défaut `829800`) ; injecté uniquement lorsque le contexte automatique est activé |
| `ANTHROPIC_MODEL` | `claudeCode.model` (facultatif) |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel` (facultatif ; ancien `ANTHROPIC_SMALL_FAST_MODEL` également) |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`. Lors d’un lancement local par abonnement, avec `nativePassthrough` activé et le mode de comptabilisation du contexte à 1M (par défaut), chaque emplacement non configuré éligible au marquage automatique reçoit son modèle natif : `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]` avec Claude Code 2.1.354 ou ultérieur, et `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]` si la version est antérieure ou inconnue. Fable utilise `claude-fable-5-2[1m]` avec Claude Code 2.1.290 ou ultérieur, et `claude-fable-5-1[1m]` si la version est antérieure ou inconnue. Régler `claudeCode.contextAccounting` sur `200k` désactive le marquage automatique `[1m]` et laisse vides les emplacements non configurés. Le bloc d’environnement manuel du tableau de bord exporte Fable uniquement si son emplacement est configuré. Sinon, le modèle Fable est choisi par Claude Code dans le terminal où le bloc est collé. |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | Libellé `/model` d'un emplacement de niveau qu'OpenCodex règle sur un alias routé (par exemple `ocx-claude-native--gpt-6.1-sol` → `gpt-6.1-sol (native)`). La même paire est écrite dans l'environnement système launchd et dans le hook shell. L'identifiant du modèle reste l'alias. Un emplacement ou un libellé que vous définissez vous-même n'est pas modifié |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | `1` lorsque `alwaysEnableEffort` est activé (conditionnel) |
| `ENABLE_TOOL_SEARCH` | `claudeCode.toolSearch` lorsqu'il est défini (conditionnel ; non injecté par défaut, la valeur par défaut de Claude Code s’applique) |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | Remplacement du contexte hérité lorsque `maxContextTokens` est défini (conditionnel) |
Les variables que vous exportez vous-même gagnent toujours. Les arguments supplémentaires passent par : `ocx claude -p "hello"`.

Une exception porte sur *l'origine* d'une variable, et non sur sa priorité. L'environnement d'exécution Bun fourni
charge automatiquement les fichiers `.env` / `.env.local` d'un projet. Une valeur `ANTHROPIC_API_KEY` résiduelle dans le
répertoire depuis lequel vous lancez la commande était donc impossible à distinguer d'une exportation volontaire et pouvait
remplacer silencieusement un abonnement claude.ai valide par la facturation API. Désormais, `ocx claude`
ignore les identifiants Anthropic introduits uniquement par un fichier dotenv du projet. Une valeur réellement exportée
dans votre shell reste toujours prioritaire, quel que soit le mode d'authentification. Pour utiliser volontairement une clé API,
exportez-la (`export ANTHROPIC_API_KEY=...`) au lieu de la laisser dans un fichier de projet.

Il en va de même pour toute autre variable introduite par un dotenv de projet, comme un `PORT`
ou une URL de base de données destinés aux outils du projet lui-même. Claude Code lancé
directement ne charge jamais de dotenv de projet : `ocx claude` tient donc ces valeurs à
l'écart de la session routée comme de la session native, tandis qu'OpenCodex peut toujours
les lire pour sa propre interpolation de configuration. Exportez la variable dans votre shell
si la session de l'agent doit la voir. Pour des réglages Claude Code propres à un projet, utilisez le bloc
`env` du fichier `.claude/settings.json` du projet, que Claude Code applique lui-même.
Ce filtrage repose sur la liste des noms de variables que le lanceur `ocx` publié transmet à
l'environnement d'exécution Bun. Un lancement direct via `bun src/cli/index.ts`, ou un
environnement trop volumineux pour être listé (sous Windows, proche de la limite de 32 767
caractères du bloc d'environnement), laisse en place les valeurs du dotenv de projet, et les
noms `OCX_*` ne sont jamais filtrés.

### Lancement natif de repli quand le routage Claude est désactivé

`ocx claude` échouait auparavant avec une erreur lorsque le routage Claude était désactivé. Il lance
désormais le binaire natif `claude` à la place, de sorte que la commande reste utile routage coupé :

| Où le routage est désactivé | Ce qui se passe |
| --- | --- |
| `claudeCode.enabled: false` dans la configuration | Lancement natif, avec un avis indiquant que le routage est désactivé |
| Le proxy en cours renvoie `enabled: false` depuis `GET /api/claude-code` | Lancement natif, avec un avis de redémarrer le service après réactivation |
| `claudeCode.enabled` absent ou `true` | Routage par le proxy, inchangé |

Seul un `false` explicite déclenche le repli : un proxy antérieur à ce champ reste donc routé. Un proxy
absent n'est pas non plus un déclencheur — routage activé, `ocx claude` démarre toujours le proxy.

Une session native ne doit pas hériter de l'état du proxy. Le repli supprime donc uniquement les valeurs
dont OpenCodex peut **prouver** la propriété : `ANTHROPIC_BASE_URL` seulement lorsqu'elle pointe vers
l'adresse de bouclage et le port configuré de ce proxy *et* que le jeton d'admission associé a bien été
émis par lui ; les leviers `CLAUDE_CODE_*` de découverte et d'auto-contexte ; et les emplacements de
modèle qui ne se résolvent qu'à travers le proxy (alias routés et identifiants `provider/model`). Tout
le reste vous appartient et est préservé — une passerelle `http://localhost:8080` sans rapport et vos
propres identifiants `sk-ant-` survivent tous les deux.

Si le modèle par défaut enregistré dans le sélecteur `/model` est réservé au proxy, la session native
bascule sur `claudeCode.model` lorsque celui-ci est utilisable nativement, et vous avertit sinon de
passer `--model <modèle Anthropic>`. Un argument `--model` explicite l'emporte toujours.

## Mode d'authentification

Claude Code a besoin d'un jeton dans `ANTHROPIC_AUTH_TOKEN` pour communiquer avec une passerelle, mais définir cette
variable désactive aussi votre connexion claude.ai et ses connecteurs. Le choix approprié dépend d'éléments que
opencodex peut détecter ; la détection automatique constitue donc le comportement par défaut.

Laissez le **Mode Auth** activé **Auto** (valeur par défaut) dans **Routage → Claude** et opencodex
prend la décision à chaque lancement :

| Ce qu'il trouve | Ce qu'il fait |
| --- | --- |
| Des identifiants OAuth Claude (compte OAuth dans `~/.claude.json`, `.credentials.json` ou trousseau macOS) | Laisse le jeton non défini, afin que votre abonnement et vos connecteurs continuent de fonctionner |
| Un `ANTHROPIC_API_KEY` exporté | Laisse `ANTHROPIC_AUTH_TOKEN` non défini et conserve la clé API ; Claude Code utilise l’authentification par clé API, qui désactive la connexion claude.ai et ses connecteurs |
| Pas d'authentification Claude du tout | Injecte un jeton d'espace réservé, donc Claude Code arrête de vous demander de vous connecter et achemine via le proxy |
| Détection impossible (trousseau illisible, fichier corrompu) | Suppose qu'un abonnement existe et affiche un avertissement — un échec de lecture ne fait jamais basculer un abonnement payant vers le proxy |

Ce choix est recalculé à chaque lancement, sans mise en cache : une connexion ou une déconnexion est donc prise en compte au prochain
appel de `ocx claude`, sans reconfiguration.

Choisissez explicitement **Abonnement** ou **Proxy** si vous souhaitez figer le comportement. Ce choix est
stocké dans `claudeCode.authMode` et n'est jamais remplacé par la détection, même si vous vous connectez ou vous
déconnectez ultérieurement. Revenez à Auto pour rendre de nouveau la décision automatique.

Sur macOS, l'intégration automatique (`claudeCode.systemEnv`) suit la même résolution : une commande
`claude` lancée sans passer par `ocx` se comporte donc de la même manière. Le fichier d'environnement est un instantané actualisé au
démarrage du proxy ou lors de l'enregistrement des paramètres, tandis que `ocx claude` effectue toujours une résolution immédiate.

## Modes Claude Desktop : passerelle (par défaut) et first-party

Choisissez le mode dans **Routage → Claude Desktop → Mode de connexion** ou avec
`ocx claude desktop apply --first-party|--gateway`. Les deux modes sont exclusifs.

### Passerelle (par défaut)

Une nouvelle installation applique par défaut le profil passerelle : toute l'application utilise
OpenCodex, y compris l'onglet Chat. Les fonctions réservées à claude.ai ne sont alors pas disponibles.
Les anciens indicateurs `--static`, `--hybrid` et `--discovery-only` sélectionnent aussi ce mode.

### First-party (sur demande)

:::caution[Risque pour le compte]
Le mode first-party fait passer le trafic de votre abonnement Claude par un proxy local d'interception.
Anthropic peut y voir une violation de ses conditions et suspendre votre compte. La passerelle est
le choix par défaut ; n'activez first-party que si vous acceptez ce risque.
:::

Le mode first-party de Desktop route son onglet Code et ses sous-agents via OpenCodex. La CLI Claude Code autonome possède un interrupteur distinct. Les deux lisent les mêmes réglages de proxy et d’autorité dans `settings.json` : si un seul mode est actif, l’autre client traverse encore le proxy local, où TLS se termine, mais ses requêtes Messages sont relayées sans modification vers Anthropic.

Le mode est enregistré dans `claudeCode.desktopMode`. Une installation ayant déjà appliqué le mode
first-party, même avant cette version, le conserve ; un profil passerelle existant reste aussi en
passerelle. Sans mode explicite, le profil passerelle sélectionné et détenu par OpenCodex, puis son
empreinte enregistrée, priment sur les réglages first-party détenus dans `settings.json` ; sans ces
indices, le mode est passerelle. Un environnement écrit uniquement pour le first-party de la CLI ne constitue pas une preuve que Desktop est en mode first-party. La synchronisation du catalogue et la mise à jour de la liste des
modèles n'écrivent jamais un profil passerelle sur une installation first-party. Si
`claudeCode.intercept.enabled: false`, l'application d'un mode first-party existant est refusée
(`intercept_disabled`) ; une nouvelle installation applique la passerelle. Un proxy d'entreprise
étranger n'est pas écrasé. Quittez complètement Desktop puis rouvrez-le après un changement.

### First-party de la CLI Claude Code

Activez l’interrupteur dans Routage → Claude ou lancez `ocx claude config set --first-party on` ; utilisez `off` pour désactiver. L’activation est refusée si le proxy local est indisponible, si l’autorité ne peut être préparée, si les réglages sont illisibles ou si des clés appartiennent à un autre programme. La désactivation reste enregistrable. Avec le seul first-party Desktop actif, définissez `NO_PROXY='*'` dans le shell pour un terminal entièrement natif. Le risque pour le compte décrit ci-dessus s’applique aussi à la CLI. Tant que le first-party est actif, OpenCodex ajoute aussi `127.0.0.1`, `localhost`, `::1` et `0.0.0.0` à `NO_PROXY` dans `~/.claude/settings.json` afin que les serveurs MCP locaux (y compris les noms `*.localhost`) contournent le proxy ; ajoutez vous-même toute autre adresse `127.x`. Une valeur `NO_PROXY` existante n’est complétée que des entrées manquantes ; à la désactivation, elle retrouve sa valeur d’origine si OpenCodex a pu l’enregistrer et que vous ne l’avez pas modifiée depuis, sinon la valeur actuelle, entrées ajoutées comprises, est conservée.
Désactiver le routage Claude conserve les variables de proxy gérées. Tant que le listener fonctionne, toutes les requêtes Messages sont relayées sans modification ; après son arrêt, `claude` ne peut plus se connecter avant le lancement d’OpenCodex ou la désactivation du first-party Desktop/CLI. Le lancement natif via `ocx claude` ne définit `NO_PROXY=*` que pour un environnement géré sans proxy HTTPS hérité d’un autre programme. Sinon il conserve ce proxy et avertit que l’interception définie dans les réglages reste active ; désactivez le first-party ou retirez ce réglage.
L’interface distingue les réglages illisibles (unknown), une URL opencodex avec jeton mais une AC étrangère (foreign : corrigez HTTPS_PROXY / NODE_EXTRA_CA_CERTS à la main) et le routage Claude désactivé avec un listener encore actif qui relaie sans modification (disabled : désactivez first-party avant le redémarrage). Sans listener, l’état est stopped ; avec une AC gérée mais un port ou jeton incorrect, il est broken. Avec le first-party actif et une interception indisponible, stopped et broken affichent routingOff : le routage Claude ou l’interception est désactivé, ou cette machine est cliente d’un autre hub opencodex ; réactivez l’interception ici ou désactivez first-party pour supprimer les réglages. Si l’interception est disponible, stopped demande de lancer opencodex et broken conseille `ocx ensure` ou un redémarrage. La CLI activée sans proxy est non appliquée ; un seul client activé avec un proxy opérationnel partage le relais ; aucun client activé avec un proxy restant produit un avertissement de réglage résiduel.
unknown signifie qu’opencodex ne peut pas déterminer si les réglages pointent encore vers son proxy. Un proxy sans jeton sur 127.0.0.1 avec une AC étrangère est local : sa propriété est incertaine ; supprimez HTTPS_PROXY de ~/.claude/settings.json si vous ne l’utilisez plus. disabled exige des réglages appliqués correspondant au listener ; un port ou jeton différent donne broken même si le routage est désactivé.

### Mode picker : modèles opencodex dans le sélecteur Code first-party

Le mode picker fait partie du mode first-party. Sur macOS, Windows et Linux, il est activé par défaut lorsque first-party
est sélectionné, sauf si `claudeCode.intercept.picker: false` est défini. Il modifie le sélecteur de
modèles de l'onglet Code de Desktop first-party pour y afficher les modèles opencodex disponibles par
leur nom. Lors de la première activation, macOS peut demander l'autorisation d'une autorité de certification
locale dans le trousseau de connexion, et Windows dans le magasin racine de l'utilisateur actuel. Cette autorité est limitée à `claude.ai` et à ses sous-domaines.
Son identité de signature exportable est protégée par le magasin d'identifiants du système et réutilisée
lors des redémarrages ordinaires. Aucune clé de signature picker en clair n'est enregistrée dans le
répertoire de configuration OpenCodex. La validation complète de l'autorité contrainte et la vérification
de la confiance du système restent obligatoires, avec sur Windows la correspondance exacte de l'empreinte et une feuille vérifiée. Avec la même identité approuvée et un magasin accessible,
un redémarrage n'ajoute ni ne supprime de réglages de confiance des certificats macOS. La restauration au démarrage
ou la vérification d'état n'installe jamais la confiance : si elle manque, est révoquée ou inconnue, le picker reste en attente.
Exécutez explicitement `ocx claude desktop picker on` ou `ocx claude desktop picker trust` pour l'accorder, y compris la confirmation Windows si nécessaire.

Une migration unique depuis une ancienne identité peut demander votre consentement pour supprimer sa
confiance. Si ce nettoyage échoue, le picker reste indisponible et le profil appliqué utilise un relais
sans déchiffrement jusqu'à sa réussite. macOS peut aussi demander de déverrouiller le trousseau ou
d'autoriser l'accès d'une application aux identifiants, y compris après un redémarrage ou une mise à jour. Sur Windows, `on` ou `trust` explicite peut afficher une confirmation d'ajout de la racine.
Sous Linux, l'activation explicite du picker utilise `certutil` pour ajouter l'autorité de certification restreinte du picker aux autorités de confiance dans la base NSS de l'utilisateur.

Lorsque le mode picker est actif, Claude Desktop accède au réseau par OpenCodex. Si OpenCodex s'arrête,
Desktop reste hors ligne jusqu'à son redémarrage complet ou jusqu'à la désactivation du mode picker.
Consultez l'état avec `ocx claude desktop picker status`, relancez l'étape de confiance avec
`ocx claude desktop picker trust`, ou désactivez-le avec `ocx claude desktop picker off`. Le tableau
de bord propose le même interrupteur dans **Routage → Claude Desktop**. Après la sélection du profil picker,
quittez complètement puis rouvrez Claude Desktop.

Le mode picker fait partie de first-party : le [risque pour le compte du mode first-party](#first-party-sur-demande)
s'applique donc aussi à ce mode.

Avant la première réponse du serveur amont, un téléversement picker sans progression pendant 60 secondes est fermé. Une expiration interrompt le téléversement sans réponse de succès ; en HTTP/2, seul le flux concerné est réinitialisé. Ce délai d’inactivité est suspendu lorsque le serveur amont exerce une contre-pression et supprimé dès la fin du téléversement ou la première réponse amont. Ce mécanisme de surveillance de l’inactivité n’ajoute aucune limite à la durée totale du téléversement ; les limites existantes de l’environnement d’exécution et du protocole restent applicables. Ce délai d’inactivité ne s’applique pas aux flux de réponse.

### Utiliser les modèles opencodex depuis l'onglet Code de Desktop (associations first-party)

En mode first-party, le sélecteur de modèles de l'onglet Code appartient à claude.ai : ses lignes
(Opus 5.5, Sonnet 5, Haiku 4.5 et les anciens modèles sous **More models**) viennent de votre
compte, et aucun réglage local ne peut y ajouter une ligne opencodex. Ce qui arrive à OpenCodex,
c'est l'identifiant de modèle Anthropic du sélecteur à chaque requête ; on associe donc une ligne
du sélecteur à une route opencodex :

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

ou utilisez **Routage → Claude Desktop → Associations de modèles de l'onglet Code** dans le tableau de bord.
Choisir **Sonnet 4.6** dans l'onglet Code est alors servi par `xai/grok-4.7`. Le sélecteur garde le
nom Anthropic, et le modèle continue d'être présenté comme ce modèle Claude par le prompt système de
Claude Code ; préférez donc des lignes que vous n'utilisez pas par ailleurs (les entrées
**More models** sont de bonnes candidates). Les associations s'appliquent dès la requête suivante ;
Desktop n'a pas besoin d'être relancé.

- Les routes suivent le vocabulaire des routes Desktop : `provider/model`, ou `native/<slug>` pour
  le pool OpenAI natif. La route doit figurer comme disponible dans le tableau de bord.
- Un identifiant de sélecteur daté (`claude-haiku-4-5-20251001`) correspond à une association non
  datée (`claude-haiku-4-5`), et les sélections `[1m]` et du mode rapide suivent la même association.
- Les associations sont enregistrées dans `claudeCode.intercept.modelMap` et ne s'appliquent qu'au
  trafic Claude Code qui passe par le proxy d'interception local : l'onglet Code de Desktop et la CLI
  `claude` autonome en mode first-party. Les sessions `ocx claude` et le point d'entrée public
  `/v1/messages` les ignorent ; le `claudeCode.modelMap` global continue de s'appliquer partout, et
  une association l'emporte sur lui pour le même identifiant.
- `ocx claude desktop status --json` rapporte les associations en vigueur sous
  `firstParty.modelBindings`.

## Profil Claude Desktop (mode passerelle)

Le profil ci-dessous n'est écrit que lorsque le mode passerelle est sélectionné.

Claude Desktop utilise un profil distinct de Claude Code. Ouvrez **Routage → Claude Desktop** dans le
tableau de bord afin de placer chaque route disponible dans l'une des quatre familles : Opus, Fable, Sonnet ou Haiku.
Dans un nouveau profil, toutes les routes appartiennent initialement à Opus. La première route Opus devient la route globale
par défaut, et chaque famille non vide conserve toujours sa propre route par défaut.

Vous pouvez faire glisser une ligne vers une autre famille. Ce geste reste facultatif : chaque ligne propose aussi une commande de déplacement
accessible à la souris, au toucher et au clavier. Utilisez **Par défaut** pour choisir la route par défaut d'une famille,
puis sélectionnez **Enregistrer et appliquer à Claude Desktop**. Les familles vides sont autorisées. Si une route par défaut enregistrée
est temporairement indisponible, la première route disponible de la famille est utilisée jusqu'à son retour.

Vous pouvez également gérer le même profil depuis la ligne de commande :

Les instructions de modification ci-dessous concernent le profil local. L'application via un hub connecté est décrite séparément plus bas.

```bash
ocx claude desktop [apply]
ocx claude desktop show [--json]
ocx claude desktop status [--json]
ocx claude desktop move <route> <opus|fable|sonnet|haiku> [--default]
ocx claude desktop default <opus|fable|sonnet|haiku> <route|none>
ocx claude desktop export <path|->
ocx claude desktop import <path> [--apply]
```

`ocx claude desktop` et `apply` appliquent le mode sélectionné : first-party écrit l'environnement
du proxy Claude Code, tandis que passerelle écrit le profil Desktop. `show` affiche un
résumé lisible ; ajoutez `--json` pour les scripts. `export -` écrit le document JSON versionné sur la sortie standard.
L'importation valide le fichier entier avant tout enregistrement : un fichier invalide laisse donc le profil actuel
inchangé. Ajoutez `--apply` pour écrire immédiatement un profil importé valide dans Claude Desktop. Utilisez `none` uniquement
pour une famille vide ; chaque famille non vide doit conserver une route par défaut.

L'application écrit dans le véritable répertoire Electron `configLibrary` de Claude Desktop : `~/Library/Application
Support/Claude/configLibrary` sur macOS, `%APPDATA%\Claude\configLibrary` sur Windows et
`${XDG_CONFIG_HOME:-~/.config}/Claude/configLibrary` sous Linux. Définissez
`OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR` pour remplacer explicitement la bibliothèque, ou
`CLAUDE_USER_DATA_DIR` pour utiliser une autre racine de données Claude Desktop. L'ancien répertoire `Claude-3p` n'est
ni lu ni supprimé automatiquement.

Les routes non Anthropic reçoivent des alias stables comme `claude-fable-5-p01q`, avec un code de quatre caractères préfixé par `p`. OpenCodex conserve
un emplacement synthétique daté en interne pour stabiliser les affectations du profil, mais n'expose pas cette date comme identifiant Desktop : les versions
actuelles de Desktop retirent les dates finales lors de la comparaison des modèles d'une session active, ce qui peut empêcher un changement. Les véritables routes Anthropic Claude conservent
leur identité. Les nouvelles routes appartiennent par défaut à la famille Opus, mais déplacer une route ne change ni le
fournisseur ni le modèle qu'elle appelle. Les anciens indicateurs `--static`, `--hybrid` et `--discovery-only`
restent disponibles pour les scripts existants.

## Intégration de l'environnement système

Lorsque `claudeCode.systemEnv` est réglé sur `true` (par défaut : **off**), `ocx start` utilise `launchctl setenv`
pour injecter `ANTHROPIC_BASE_URL` et les variables d'environnement Claude Code associées à l'échelle du système.
Les nouvelles fenêtres et les nouveaux onglets du terminal font donc passer les commandes `claude` ordinaires
par le proxy sans nécessiter le wrapper `ocx claude`. Les shells déjà ouverts ne sont pas concernés et doivent
être rouverts.

`ocx stop` et l'arrêt du proxy **suppriment les variables injectées** (ils ne restaurent pas les valeurs précédentes —
seules les clés injectées par opencodex sont supprimées). Le proxy écrit également `~/.opencodex/claude-env.sh` ;
`ocx start` installe le hook source `.zshrc` uniquement lorsqu’un exécutable Claude Code CLI est
présent dans le `PATH`. Au démarrage et avec `ocx ensure`, le hook appartenant à OpenCodex est supprimé
si aucun exécutable du CLI Claude Code n’est trouvé dans le `PATH` ou si l’intégration de l’environnement
système est inactive. Claude Desktop utilise son propre profil et ne déclenche pas l’installation du hook shell.

Tant que les emplacements Opus et Sonnet ne sont pas définis, les valeurs partagées suivent la version de Claude Code trouvée par le proxy. Si le `claude` d'un nouveau shell est antérieur à 2.1.354, `claude-env.sh` fait passer ce shell à `claude-opus-5-5[1m]` et `claude-sonnet-5-5[1m]`. Il lit la version dans les fichiers installés sans lancer Claude Code, avec le `PATH` en vigueur au chargement du fichier. S'il ne peut pas déterminer la version, les valeurs partagées restent en place. Les applications qui reçoivent leur environnement uniquement de `launchctl` utilisent toujours les valeurs partagées. Si l'une d'elles exécute un Claude Code plus ancien, définissez les deux emplacements dans OpenCodex. Une valeur que vous avez exportée dans votre shell, ou définie avec `launchctl` avant qu'opencodex n'injecte cette clé, reste prioritaire : modifiez-la ou supprimez-la d'abord.

Chaque emplacement est traité séparément. `claude-env.sh` ne le modifie que s'il n'est pas défini dans OpenCodex et contient exactement la valeur automatique. Une valeur que vous exportez vous-même est conservée, sauf si elle est identique à la valeur automatique.

Désactivez cette intégration avec `claudeCode.systemEnv: false` dans la configuration ou avec le commutateur de l'interface.
La fonctionnalité est réservée à macOS ; sur les autres plateformes, utilisez `ocx claude`.

## Transfert direct natif Claude (utilisation de l'abonnement)

Sans remplacement d'authentification, Claude Code conserve son identifiant OAuth claude.ai et l'envoie au proxy.
Les requêtes visant de véritables modèles `claude*`/`anthropic*`, sans alias ni correspondance dans la carte des modèles, sont transmises
**sans modification** à `api.anthropic.com` avec vos identifiants. Les fonctionnalités bêta, les signatures de réflexion, la mise en cache
des invites et l'identité de facturation restent entièrement natives, tandis que les modèles routés continuent de fonctionner dans la même session
au moyen des alias du sélecteur.

**Traitement des en-têtes :** les en-têtes de proche en proche, ainsi que `host`, `content-length`, `accept-encoding`,
`x-opencodex-api-key` et `origin` sont toujours supprimés avant le transfert. Sur une liaison sans bouclage,
le relais natif nécessite également des informations d'identification de proxy valides dans `x-opencodex-api-key` ; `Authorization`
et `x-api-key` sont alors réservés à Anthropic. Un secret d'admission du proxy trouvé dans l'un des en-têtes d'identification du fournisseur
est supprimé, tandis qu'un véritable identifiant du fournisseur présent dans l'autre en-tête est conservé. Les en-têtes d'identification
ambigus, dont les valeurs sont jointes par des virgules, ne sont jamais transmis.

Le relais se déclenche lorsque toutes ces conditions sont remplies : `nativePassthrough` n'est pas `false` ;
le modèle commence par `claude` ou `anthropic` ; le jeton porteur ou `x-api-key` commence par `sk-ant-` ;
la résolution par alias et carte des modèles renvoie le même modèle sans modification ; enfin, sur une liaison hors bouclage,
l'en-tête d'admission dédié du proxy est valide. Par conséquent, l'avertissement
« Les connecteurs claude.ai sont désactivés » n'apparaît plus avec `ocx claude`.

La seule modification du corps concerne les identifiants d'appel d'outil. Un `tool_use.id` ou `tool_result.tool_use_id` qu'Anthropic refuserait (caractères hors de `a-zA-Z0-9_-`, ou plus de 64), par exemple créé plus tôt dans la session par un modèle routé, est réécrit en identifiant conforme sans rompre l'appariement appel/résultat. Les identifiants conformes sont envoyés tels quels, et un identifiant vide reçoit une erreur 400 locale.

Désactivez ce comportement avec `claudeCode.nativePassthrough: false`,
`ocx claude config set --native-passthrough off` ou l'interrupteur **Relais Claude natif** sous le
groupe de comptes Claude dans Providers → Anthropic Claude → Accounts du tableau de bord ; définissez une autre destination avec
`claudeCode.anthropicBaseUrl`. Les alias d'entrée du sélecteur de modèles Claude et de Claude Desktop sont résolus avant
`modelMap`. Une entrée `modelMap` dont la clé est un identifiant de modèle brut dirige la demande
vers le modèle cible chez l'autre fournisseur, que le relais soit activé ou désactivé. Relais
désactivé, un identifiant brut de modèle Claude sans correspondance passe au routeur. Celui-ci vérifie d'abord
les alias de politique de routage, puis les alias de combos. Sans correspondance, il examine dans l'ordre un fournisseur activé dont le `defaultModel` est cet identifiant, un
fournisseur `anthropic` ou `anthropic-*` activé, un fournisseur dont la liste de modèles contient
l'identifiant, un alias de modèle du fournisseur, puis le fournisseur par défaut. Quand la route est un fournisseur OAuth
Anthropic, les comptes Anthropic enregistrés dans OpenCodex servent la requête ; un deuxième compte
enregistré ajoute la bascule sur 429, et le [groupe de comptes OAuth Claude](#groupe-de-comptes-oauth-claude-expérimental) proactif s'applique
dès que `anthropicAccountPool.enabled` est activé. Le routage suit le réglage dès la requête suivante ;
relancez les sessions Claude Code déjà ouvertes pour que leurs emplacements de modèle et leurs fenêtres
de contexte correspondent.

## Claude Desktop connecté à un hub distant

Sur une machine connectée, `ocx claude desktop apply` ou `ocx claude desktop` récupère
l'instantané Desktop du hub et écrit son origine ainsi que ses identifiants exacts dans la
configuration Desktop locale, sans créer d'alias locaux. Les modes static/hybrid copient les
entrées ; discovery-only utilise l'origine du hub sans intégrer la liste.

Le hub gère le profil, les familles et les valeurs par défaut. Modifiez-les sur le hub, puis
réappliquez côté client et sélectionnez à nouveau le modèle dans Desktop. Les anciens alias
créés uniquement sur le client nécessitent aussi cette opération. `show`, les modifications
locales et import/export restent locaux. En connexion distante,
`ocx claude desktop import <path> --apply` est refusé avant l'enregistrement ; sans `--apply`,
l'importation reste locale.

La lecture utilise l'identifiant d'accès aux données de la connexion existante, sans jeton
administrateur ni envoi de profil. Un ancien hub incompatible, une réponse invalide ou une liste
Desktop vide fait échouer l'application, sans catalogue local ni adresse de bouclage de secours.
Mettez à jour ou configurez le hub, puis réappliquez.

Ce changement d'alias ne résout pas la demande distincte de [#3719](https://github.com/lidge-jun/opencodex/issues/3719) concernant la relecture de
`thinking` / `redacted_thinking` et le cache de prompts. L'accès au proxy seul n'active pas le
passthrough Anthropic natif ; les routes Anthropic traduites peuvent néanmoins utiliser le cache.
La fidélité de relecture et la comparaison des accès au cache restent à traiter séparément.

### Rotation des clés, récupération et déconnexion

La rotation et la récupération mettent à jour la clé du profil Desktop géré par la connexion
avec celle de la connexion locale, sans réapplication manuelle pour migrer la clé. Les ID de
modèles, familles, valeurs par défaut et la sélection courante sont conservés ; la rotation ne
resélectionne pas le profil géré et ne réactive pas une intégration désactivée. Dans le JSON CLI,
`rotation: "committed"` signifie que la nouvelle clé est active ; `rotation: "rolled_back"` signifie
que l'ancienne a été conservée ou restaurée, sans prétendre qu'elle a été révoquée. Une récupération
incertaine ou incomplète n'est pas annoncée comme une rotation réussie.

La première application connectée conserve les paramètres gérés et la sélection antérieurs pour
les restaurer. Réapplication et rotation ne remplacent pas cette référence initiale.
`ocx disconnect` restaure les paramètres appartenant à la connexion en préservant les champs
ajoutés par l'utilisateur et les autres profils. La sélection antérieure n'est restaurée que si
le profil géré reste sélectionné ; un autre profil valide choisi depuis reste sélectionné.
Un profil créé puis enrichi par l'utilisateur est conservé en mode standard lisible.
`--keep-catalog` conserve le catalogue, pas la clé Desktop de la connexion.

Un ancien profil géré sans historique peut être migré s'il appartient sans ambiguïté au hub
courant et à une clé de connexion reconnue. Apply, rotation/récupération ou déconnexion directe
le prennent en charge sans nouveau drapeau ni réapplication préalable. Un avertissement précise
que la déconnexion utilisera le mode standard faute de paramètres antérieurs enregistrés.
Seuls les paramètres de passerelle appartenant à la connexion sont retirés ; les champs utilisateur
et une sélection distincte valide restent intacts. Ce résultat est un repli standard, pas une
restauration de l'original.

Les conflits de paramètres gérés, identifiants inconnus ou données de restauration endommagées
sont conservés et signalés. Un nettoyage interrompu reprend uniquement pour la même connexion,
sans effacer une nouvelle connexion ni annoncer une restauration incomplète comme terminée.
Terminez la récupération de rotation avant la déconnexion et gardez le même choix de conservation
du catalogue lors d'une nouvelle tentative.

Quittez complètement puis rouvrez Claude Desktop après application, rotation/récupération ou
restauration : le processus en cours peut garder l'ancienne clé. Aucun redémarrage automatique
n'est effectué. La déconnexion locale ne révoque pas automatiquement la clé du hub et n'efface
pas les copies externes ; révoquez-la séparément sur le hub si nécessaire.

## Le sélecteur /model (« Depuis la passerelle »)

Claude Code 2.1.129+ découvre les modèles de passerelle via `GET /v1/models?limit=1000` et les répertorie dans
le sélecteur natif `/model`. Une ligne sans `description` affiche « From gateway » ; opencodex en envoie une pour
chaque ligne du CLI Claude Code (`Routed by OpenCodex to <provider>/<model>` ; lignes natives : `Routed by OpenCodex to native <model>` ; les lignes Fast ajoutent ` · Fast` et les lignes 1M gardent la description de base), que Claude Code 2.1.257+ affiche
à la place. Claude Code 2.1.278 accepte un identifiant qui contient `claude` ou `anthropic`. Un identifiant inconnu qui commence par `claude-` est compté à 200k sauf si le compactage est désactivé, donc opencodex expose les modèles routés sous forme d'alias stables et réversibles qui contiennent `claude` sans commencer par `claude-` :

| Surface | Format | Exemple |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>` (simple) ou `ocx-claude2-…` (échappé) | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>` (emplacement base36 de 3 caractères) | `claude-fable-5-p01q` |

Le proxy choisit la famille pour chaque requête : `?ids=cli` ou `?ids=desktop` est prioritaire ; à défaut, l'agent utilisateur
`claude-code/*` reçoit la forme lisible de la CLI et les autres clients reçoivent le code Claude Desktop.
Les deux familles restent toujours décodables : un modèle enregistré sous l'une ou l'autre forme dans `settings.json` continue de fonctionner.
Chaque entrée porte un nom d'affichage explicite, comme `gemini-3-pro (gemini)`, ainsi que toutes les capacités du modèle
(échelle d'effort de raisonnement et types de réflexion) dans la structure officielle ModelInfo. Le mode passerelle tierce de Claude
Desktop peut ainsi proposer son sélecteur d'effort. Les véritables modèles Anthropic conservent leurs
identifiants canoniques. La date synthétique 2026 désigne un emplacement interne, et non une date de publication. Les
anciens alias hachés et les identifiants `claude-ocx-<provider>--<model>` des configurations antérieures sont
toujours résolus, tout comme les identifiants échappés `claude-ocx2-<provider>--<model>`. Un identifiant hérité
enregistré est toujours acheminé, mais Claude Code continue de le compter à 200k. Choisissez une fois `ocx-claude-`
à la place d'un `claude-ocx-` enregistré, et `ocx-claude2-` à la place d'un `claude-ocx2-` échappé, pour que la vraie
fenêtre de contexte et le compactage s'appliquent tous les deux.

Si le sélecteur situé au bas de Claude Desktop ne modifie pas le modèle d'une conversation 3P déjà en cours,
vous pouvez essayer `/model <id>`, mais ce contournement peut également échouer sur les versions de Desktop
concernées. Le [ticket #3782](https://github.com/lidge-jun/opencodex/issues/3782) rapporte que sous Windows,
avec Claude Desktop 1.46388.4, la conversation continue d'utiliser son modèle initial après des changements
via le sélecteur du bas comme via `/model`. Ce signalement ne permet pas d'établir quel composant du client
ou du routage est à l'origine de ce comportement.

Vous pouvez aussi essayer de sélectionner le modèle par défaut souhaité dans le profil Claude Desktop
d'OpenCodex, de réappliquer ce profil et de démarrer une nouvelle conversation. Il s'agit d'une étape de
dépannage, sans garantie de résolution. OpenCodex ne peut pas observer l'état du sélecteur ; il achemine
l'identifiant du modèle porté par chaque requête. Vérifiez ce que le client envoie sous **Logs → requestedModel**.

Les modèles dont la fenêtre de contexte effective du catalogue atteint 1M ou au moins le seuil de compactage par défaut (829 800) obtiennent une ligne supplémentaire `…[1m]` dans le sélecteur.
Sa sélection indique à Claude Code la fenêtre complète de 1M pour ce modèle, tout en maintenant le compactage automatique ; le proxy retire
le marqueur avant le routage.
La sélection est conservée dans le champ `model` de `settings.json` ; pour les requêtes entrantes, l'alias est de nouveau
résolu vers le modèle routé. Avec les anciennes versions de Claude Code, le sélecteur reste natif : définissez les modèles au moyen de
`ANTHROPIC_MODEL` ou tapez n'importe quel identifiant routé avec `/model` (Claude Code fait passer les chaînes).

**Règles de grammaire des alias :** le fournisseur ne doit contenir ni `/` ni `--`, et ne doit pas être égal à `native`.
Les identifiants de modèle simples, sans `/` ni `~`, conservent le préfixe v1 `ocx-claude-…`. Ceux qui contiennent `/` ou
`~` utilisent le préfixe v2 `ocx-claude2-…` avec des échappements (`/` → `~s`, `~` → `~t`), par exemple :
`openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`.
Les alias v1 décodent littéralement (donc un identifiant de modèle historique qui contenait les séquences de deux caractères
`~s` / `~t` est conservé) ; les alias v2 développent les échappements. Les routes impossibles à représenter sous une forme lisible
utilisent l'alias haché. Les identifiants de modèle peuvent contenir `--` (la résolution se sépare uniquement au premier
`--`) ; les identifiants natifs contenant `--` utilisent eux aussi la forme hachée.

**Ordre de résolution du modèle :** retrait du marqueur `[1m]` → décodage de l'alias lisible → décodage de l'alias haché
de Claude Desktop → correspondance exacte dans `modelMap` → correspondance sans date (suffixe `-20250514` retiré) → transfert direct.

<a id="desktop-alias-resolution"></a>

Un ID Desktop de forme datée non résolu peut aussi être un véritable modèle natif absent de
la découverte. Messages et count-tokens renvoient HTTP 503 avec l’erreur fixe `desktop_model_mapping_unavailable` lorsque les informations disponibles ne permettent pas de résoudre cet ID ; cela ne
prouve pas que le modèle est invalide. Les anciens alias de type hash inconnus restent rejetés
avec HTTP 400. Aucun des deux cas ne retire la date ni ne choisit une autre route. Les ID connus,
les correspondances enregistrées et les entrées exactes de `modelMap`, dont les véritables ID
natifs reconnus, conservent leur traitement. Actualisez la découverte ou réappliquez le profil du
hub connecté avant de réessayer ; une simple nouvelle tentative ne garantit pas la résolution.

Chaque entrée porte un nom d'affichage tel que `gemini-3-pro (gemini)`, ainsi que toutes les fonctionnalités du modèle
(échelle d'effort de raisonnement et types de réflexion) dans la structure officielle `ModelInfo`. Les véritables modèles Anthropic
conservent leurs identifiants canoniques sur les deux interfaces.

### Marqueur `[1m]` de variante contextuelle

Ces vérifications utilisent la fenêtre effective du catalogue, qui peut inclure une [estimation pour un fournisseur personnalisé](/fr/reference/configuration/providers/#contexte-des-fournisseurs-personnalisés). Une estimation ne garantit pas la capacité réelle du relais.

Les modèles dont la fenêtre de contexte effective du catalogue atteint 1M ou au moins le seuil de compactage par défaut (829 800)
obtiennent une ligne supplémentaire `…[1m]` dans le sélecteur. Ce plancher est fixe : modifier la valeur de compactage ne l'abaisse pas,
et un modèle Claude sur une route Anthropic doit réellement atteindre 1M. Sans contexte automatique, seule une fenêtre de 1M compte.
Au-delà de la fenêtre réelle, l'erreur `prompt is too long` déclenche le compactage automatique de Claude Code. En la sélectionnant, Claude Code
tient compte d'un contexte complet de 1M. Le proxy supprime le suffixe `[1m]`, sans tenir compte de la casse, avant la
résolution de l'alias et le routage.

## Contexte automatique (modèles à grand contexte sans plafond 200k)

Claude Code attribue une limite de 200k jetons à tout modèle qu'il ne reconnaît pas. Le **contexte automatique**, activé
par défaut, corrige ce comportement :

1. Les variables d'environnement de lancement reçoivent le marqueur `[1m]` lorsque la fenêtre effective du catalogue dépasse 200k **et**
   atteint au moins le seuil de compactage automatique configuré. Les lignes de découverte et du sélecteur Desktop ne suivent pas
   ce seuil : elles utilisent le plancher fixe de 829 800 jetons (1M réel pour un modèle Claude sur une route Anthropic).
2. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (`829800` par défaut, plage `100000`–`1000000`) est injecté afin
   que la conversation soit automatiquement résumée à ce seuil. Pour les sessions routées, `ocx claude`
   peut utiliser `--settings` pour appliquer des seuils par modèle lorsque le catalogue contient des
   fenêtres plus petites. Si les arguments dépassent la limite du lanceur, la variable reste utilisée.

Le JSON généré relève de la configuration en ligne de commande de Claude Code, au-dessus des fichiers locaux, du projet et de l’utilisateur, et en dessous des paramètres administrés. Passer `--settings <file>` ou `--autocompact` désactive la génération de ce JSON. Le lanceur transmet les arguments `--settings` tels quels et laisse Claude Code lire les fichiers.

Quand l’une de ces options désactive la génération du JSON, le lanceur conserve `CLAUDE_CODE_AUTO_COMPACT_WINDOW` si le contexte automatique la définit. Une valeur exportée explicitement est aussi conservée et désactive la génération du JSON. Dans Claude Code, une valeur valide de cette variable prévaut sur `--autocompact` et les réglages de compactage enregistrés. Pour utiliser les réglages de compactage d’un fichier, définissez `claudeCode.autoContext` sur `false` pour désactiver l’injection automatique, retirez toute valeur exportée de `CLAUDE_CODE_AUTO_COMPACT_WINDOW` et passez `--settings <file>`. Voir [l’ordre de priorité du compactage automatique de Claude Code](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window).

Le lanceur omet les réglages générés et conserve les arguments et l’environnement de lancement d’origine si un argument correspond exactement à une commande ou à un alias de Remote Control (`remote-control`, `rc`, `bridge`, `remote` ou `sync`), y compris une valeur d’option ou un argument après `--`.

Trois états de configuration :

- **absent / `true`:** activé (par défaut)
- **`false` :** désactivé — pas de marqueurs, pas d'injection de fenêtre de compactage
- **ancien réglage `maxContextTokens` défini :** le contexte automatique est implicitement désactivé

La valeur de compactage est réglable dans **Routage → Claude**. **Avertissement :** une valeur supérieure à la fenêtre réelle d'un modèle
rend ce modèle inutilisable : les tours échouent avant que le résumé puisse se déclencher.

La normalisation des réponses d'erreur Messages utilise un texte fixe, sans conserver le texte du fournisseur ni les nombres de jetons. Un dépassement de contexte reconnu renvoie `prompt is too long: The request exceeds the model's context window.`. Dans un flux, un bloc dont le premier champ est l'événement error est conservé jusqu'à 1 Mio ; au-delà, une erreur fixe sans phrase de compaction est renvoyée. Consultez le [guide anglais](/guides/claude-code/#auto-context-big-context-models-without-the-200k-ceiling) pour la portée et les deux exceptions.

Les modèles Anthropic natifs dont le contexte est inférieur à 1M ne sont jamais marqués automatiquement. Une fenêtre de compactage que vous exportez vous-même
reste prioritaire pour le marquage des variables de lancement ; le proxy s'appuie sur votre valeur pour déterminer les modèles qui peuvent recevoir le marqueur sans risque.
Les lignes de découverte ignorent cet export et conservent le plancher fixe.
Les valeurs de configuration invalides définies manuellement reviennent à 829,800.

### Comptabilisation du contexte (1M par défaut, 200k sur option)

`claudeCode.contextAccounting` fixe ce qu'opencodex choisit par défaut. Absent (`1m`, valeur par défaut), les modèles à
longue fenêtre sont proposés à 1M dans les emplacements d'environnement du lancement, les sélecteurs Desktop, Desktop 3P
(`prefer1m`) et les sous-agents générés. Avec `200k`, rien n'est marqué `[1m]` automatiquement, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
n'est pas injecté et Desktop 3P retire `prefer1m` tout en gardant `supports1m`. Un sélecteur que vous marquez vous-même `[1m]`
reste disponible (les sous-agents générés ou forcés retirent toujours un marqueur que la fenêtre du modèle ne peut pas porter), et
la découverte liste toujours les lignes `· 1M` des modèles dont la fenêtre du catalogue atteint au moins 1M. `200k` l'emporte sur le contexte automatique : une valeur
de compactage que vous exportez ne réactive pas le marquage automatique, mais opencodex laisse votre export en place.

```bash
ocx claude config set --context-accounting 200k
```

### Environnement effectif des modèles

`effectiveModelEnv` calcule six emplacements injectés par `ocx claude`, l'environnement système ou le fichier d'environnement du shell :
`ANTHROPIC_MODEL`, les quatre variables `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL` et l'ancienne variable
`ANTHROPIC_SMALL_FAST_MODEL`. Le modèle Haiku effectif vaut `tierModels.haiku ?? smallFastModel` et alimente
les deux variables Haiku.

Quand `ocx claude` se lance en mode abonnement, la connexion propre de Claude Code envoie un identifiant Claude nu comme `claude-sonnet-5` directement à Anthropic ; ces identifiants prennent donc leur fenêtre de contexte dans le registre des fournisseurs, quoi qu'un autre fournisseur indique pour le même identifiant. Un emplacement Opus, Sonnet ou Fable non défini reçoit alors l'identifiant natif vers lequel Claude Code résout cet alias, avec le marqueur `[1m]`, car derrière une passerelle Claude Code compte un identifiant sans marqueur à 200k. Une ligne `anthropic` plafonnée sous 1M ou une entrée `claudeCode.modelMap` laisse son identifiant sans marqueur, et Haiku n'est jamais rempli ni marqué. Avec une authentification par proxy ou `nativePassthrough` désactivé, c'est le routeur qui décide, et seule la fenêtre d'une ligne routée compte. L'environnement système et le fichier du shell laissent les emplacements non définis vides, car leurs valeurs atteignent aussi les lancements qui passent par un hub.

Lorsque `tierModels.haiku` et `smallFastModel` sont absents, OpenCodex laisse les deux variables auxiliaires non définies ; Claude Code choisit ensuite son modèle d'assistance natif (actuellement Sonnet), qui peut entraîner des frais de fournisseur natif.

## Agents de la liste (injectAgents)

`ocx claude` (ainsi que le démon d'environnement système) synchronise la liste des sous-agents exposés (onglet Sous-agents,
jusqu'à 5 modèles) ainsi que `ocx-self` dans `~/.claude/agents/ocx-*.md`.

- **`ocx-self`** épingle le modèle par défaut de votre sélecteur `/model` (avec repli sur `claudeCode.model`) ; il est omis
  quand ni l’un ni l’autre n’existe. Il utilise l'héritage de modèle.
- Chaque corps d'agent contient une directive `<!-- ocx-route: <model> -->` — le proxy l'utilise pour
  épingler la véritable route. L'argument `model` de l'outil Agent est donc inopérant ; utilisez `"haiku"` comme
  espace réservé.
- Le frontmatter contient le nom d'affichage ; le routage est déterminé par les directives.
- Seuls les fichiers `ocx-*.md` vérifiés par marqueur contenant `generated-by: opencodex` sont toujours
  écrasés ou supprimés ; vos propres agents ne sont jamais modifiés.
- Les fichiers sont synchronisés atomiquement par fichier (écriture + renommage).
- `enabled: false` ou `injectAgents: false` élague toutes les définitions dont la propriété est vérifiée.
- Les requêtes PUT de l'interface et les changements de liste déclenchent immédiatement une nouvelle synchronisation ; le lanceur et l'environnement système se synchronisent au démarrage.

Utilisation : `subagent_type: "ocx-gpt-5-6-sol"`. Les cibles compatibles avec un contexte de 1M portent automatiquement `[1m]`.

## Élision des compétences intégrées (blockedSkills)

La compétence `claude-api` fournie avec Claude Code injecte environ 840 Ko (~136k jetons) de documentation Anthropic
et se déclenche automatiquement lorsque des modèles Claude sont mentionnés. Les modèles routés n'ont pas été entraînés sur cet ensemble ;
par défaut, opencodex remplace donc le contenu de la compétence par un bref contenu de remplacement dans les requêtes **routées**.
Le transfert Anthropic natif reste intact.

**Deux vecteurs sont pris en charge :**

1. **Résultat d'outil :** pour les appels assistant `Skill(...)`, le corps `tool_result` associé est
   remplacé par un contenu minimal lorsque l'entrée JSON en minuscules contient un nom bloqué.
2. **Vecteur de bloc de texte :** un bloc de texte utilisateur d'au moins 10 000 caractères commençant par
   `Base directory for this skill: ` — est reconnu lorsque le nom de base du répertoire correspond à un nom bloqué
   (insensible à la casse). La ligne du répertoire n'est inspectée que jusqu'à 4 096 unités de code UTF-16 ;
   une ligne plus longue est envoyée telle quelle, y compris sans saut de ligne final.

Configurez cette fonction avec `claudeCode.blockedSkills` (`["claude-api"]` par défaut ; `[]` désactive entièrement
l'élision). Le contenu de remplacement préserve l'association entre l'appel d'outil et son résultat.

## Mappage des modèles (interception)

`claudeCode.modelMap` réécrit les identifiants de modèle Anthropic entrants avant le routage :

```json
{
  "claudeCode": {
    "modelMap": {
      "claude-sonnet-4-5": "gemini/gemini-3-pro",
      "claude-haiku-4-5": "gemini/gemini-3-flash"
    }
  }
}
```

Ordre de recherche : alias de découverte → identifiant exact → identifiant sans le suffixe de date (`-20250514`) → transfert direct.

Voir la [résolution des alias Desktop](#desktop-alias-resolution) pour les règles de rejet.

## Matrice des services auxiliaires : recherche web et compréhension des images

Les modèles routés ne disposent pas tous des mêmes outils hébergés ou de la même prise en charge des images. opencodex comble ces lacunes
avant que le modèle principal ne réponde :

- Le **service auxiliaire de recherche web** exécute la véritable recherche hébergée, puis fournit au modèle routé la réponse et ses
  sources sous forme de résultat d'outil.
- Le **service auxiliaire de vision** décrit une image jointe avant d'appeler un modèle répertorié dans
  `noVisionModels`, puis remplace l'image par cette description.

Les deux services auxiliaires peuvent utiliser l'un ou l'autre moteur :

| Moteur | Fonctionnement | Prérequis |
| --- | --- | --- |
| `openai` | Un petit modèle GPT via le fournisseur ChatGPT `forward` | Une connexion ChatGPT et un fournisseur actif avec `authMode: "forward"` |
| `anthropic` | Claude au moyen d'identifiants OAuth Anthropic stockés ; la recherche web utilise `web_search_20250305` et le service de vision envoie l'image à Claude pour qu'il la décrive | Un fournisseur actif avec `adapter: "anthropic"` et `authMode: "oauth"`, dont le compte actif stocké n'est pas marqué `needsReauth` |

Une valeur `backend` explicite est toujours prioritaire. Si elle est omise, opencodex sélectionne `anthropic` lorsqu'un
compte OAuth Anthropic enregistré existe ; sinon, il sélectionne `openai`. Une sélection explicite de
`anthropic` sans identifiants utilisables **échoue de manière sûre** : opencodex n'emprunte pas silencieusement les
identifiants ChatGPT et ne change pas de moteur. Le moteur OpenAI reste lui aussi désactivé sans connexion ChatGPT
et sans fournisseur de transfert.

Les nouvelles tentatives routées issues de Claude joignent la connexion ChatGPT principale à la requête interne ; les services auxiliaires
OpenAI restent donc accessibles même si la requête entrante de Claude Code ne porte que l'identifiant du proxy.
Cet identifiant n'est jamais transmis au fournisseur principal routé.

```json
{
  "webSearchSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxSearchesPerTurn": 3
  },
  "visionSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxDescriptionsPerTurn": 8
  }
}
```

`maxDescriptionsPerTurn` limite le nombre de nouvelles descriptions d'images pendant un tour du modèle principal. Les résultats trouvés dans le cache et
les descriptions identiques déjà en cours ne consomment pas cette limite. Les descriptions réussies des images `data:`
sont mises en cache selon le moteur, le modèle, le niveau de détail, les octets de l'image et le contexte de la requête ; une même
paire image-contexte n'est donc pas décrite de nouveau à chaque tentative. Les images distantes `https:` ne sont jamais
mises en cache, car leur contenu peut changer.

Consultez la [référence de configuration](/fr/reference/configuration/server/#services-auxiliaires) pour chaque clé.
La recherche web et la description d'images avec OAuth Anthropic réutilisent les identifiants Claude Code existants du magasin
d'empreintes précédent. Testez néanmoins ces fonctions avec votre compte et votre charge de travail avant de vous y fier
pour de longues exécutions sans surveillance.

<!-- TODO(WP5 GUI): Add the sidecar settings-screen walkthrough after the GUI controls ship. -->

## Effort de raisonnement

Pour les requêtes traduites de Messages vers Responses, le paramètre `/effort` de Claude Code est converti comme suit :

| Format du protocole | Correspondance |
| --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | Effort transmis directement (`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`\|`ultra`) |
| `thinking.type: "enabled"` + `budget_tokens` | ≤4096→`low`, ≤16384→`medium`, ci-dessus→`high` |
| `thinking.type: "disabled"` | `reasoning: { effort: "none" }` ; résumé omis |

Pour les requêtes traduites, le niveau obtenu apparaît dans la colonne **Effort de raisonnement** du journal des demandes.
Les requêtes Messages natives gérées consignent le budget de réflexion activé sous la forme `budget:<tokens>`
en l'absence d'un `output_config.effort` reconnu ; cette journalisation ne modifie pas le corps transmis.

## Traduction entrante (Messages → Réponses)

Le proxy traduit chaque requête Anthropic Messages API au format Codex Responses API :

| Entrée Messages | Sortie Responses |
| --- | --- |
| Niveau supérieur `system` | `instructions` (blocs de texte joints par `\n\n`). Pour GPT-6.2 Sol/Astra et GPT-6.3 Astra via la connexion Codex, envoyé comme premier message `developer` afin d'être mis en cache |
| `messages[].role: "system"` | Traduits en messages `developer` à leur position d'origine |
| Texte/image utilisateur | `input_text` / `input_image` (base64 → données URL) |
| Texte assistant | `output_text` |
| Assistant `tool_use` | `function_call` (`input` → JSON-stringifié `arguments`) |
| Utilisateur `tool_result` | `function_call_output` (`is_error` → préfixe `[tool error]`) |
| Relecture de `thinking` / `redacted_thinking` | Éléments `reasoning` avec enveloppes `ocxr1` bornées pour les signatures et les contenus masqués |
| Outils fonctionnels | `{type: "function"}` (`web_search*` → `{type: "web_search"}`) La recherche hébergée avec `allowed_domains`, `blocked_domains` ou `user_location` est omise sur les routes Responses/Chat traduites ; la forcer renvoie 400. Les définitions de fonctions `defer_loading` valides restent appelables comme fonctions ordinaires. Voir les [limites de traduction](/guides/claude-code/#search-restrictions-and-deferred-tools-on-translated-routes). |
| `tool_choice` | `auto`→`auto`, `none`→`none`, `any`→`required`, fonction nommée→`{type:"function",name}`, hébergée WebSearch/web_search→`{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

Le mode automatique de Claude Code envoie toujours `stop_sequences`. Pour les modèles de la liste `noStopModels` du fournisseur routé, OpenCodex omet `stop` sur les fils Chat Completions et Responses, afin que les modèles de raisonnement xAI comme grok-4.7 et grok-4.6 ne renvoient pas `400 invalid-argument` et ne soient pas marqués temporairement indisponibles. Voir [`noStopModels`](/fr/reference/configuration/providers/).

Sur l’adaptateur Anthropic prévu, les blocs signés non masqués (y compris thinking vide) et les blocs redacted opaques sont préservés. `hideThinkingSummary` reste inchangé : le texte signé masqué localement n’est pas exposé aux clients Claude ; sa relecture sans perte via cette frontière reste non établie. Les anciennes enveloppes combinées ne permettent pas de rétablir l’ordre après émission du texte en streaming. `claudeCode.compatibility: "enforce"` refuse toujours la relecture thinking. Cela ne prouve ni l’acceptation réelle par Anthropic ni une amélioration du cache ; [#3719](https://github.com/lidge-jun/opencodex/issues/3719) reste ouvert.

**Cas d'erreur (400) :** JSON mal formé ; `model` absent ou vide ; `messages` absent ou vide ; rôle non pris en charge ;
`tool_result` sans `tool_use_id` ; `tool_use` sans identifiant ni nom ; `tool_choice` nommé sans nom.

## Traduction sortante (Réponses → Messages SSE)

| Événement de réponses | Messages SSE |
| --- | --- |
| `response.created` | `message_start` + `ping` |
| Battement de coeur | `ping` |
| Deltas de texte | `content_block_start` → `content_block_delta` (texte) → `content_block_stop` |
| Résumé ou texte de raisonnement | Bloc `thinking` avec la signature relue, ou une enveloppe de secours `ocxr1` bornée |
| Raisonnement expurgé | Blocs `redacted_thinking` relus depuis l'enveloppe de raisonnement |
| Trames d'appel de fonction | Bloc `tool_use` avec `input_json_delta` |
| Événement terminal | `message_delta` → `message_stop` |
| EOF avant la borne | style 502 `api_error` |

**Mappage du motif d'arrêt :** `completed` → `tool_use` (si un bloc `tool_use` du client est présent), `refusal` (si l'amont a envoyé un texte de refus, [détails](/reference/proxy-formats/#post-v1messages-and-count_tokens)) ou `end_turn` ;
`incomplete/max_output_tokens` → `max_tokens` ; `incomplete/content_filter` → `refusal`.

**Taxonomie des erreurs :** 400 `invalid_request_error`, 401 `authentication_error`,
402 `billing_error`, 403 `permission_error`, 404 `not_found_error`, 409 `conflict_error`,
413 `request_too_large`, 429 `rate_limit_error`, 504 `timeout_error`, 529 `overloaded_error`,
autre 5xx `api_error`. `Retry-After` est envoyé en secondes entières (une date HTTP devient le nombre de secondes restantes), plafonné à huit jours.

## Mise en cache des prompts et utilisation des jetons

**Requêtes routées vers Anthropic :** l'adaptateur gère les points de rupture du cache pour les outils, le contenu système
et l'avant-dernier message utilisateur, ainsi que le champ `cache_control` automatique de premier niveau. Les tours stables
atteignent généralement un taux d'accès au cache d'environ 99.9 %.

**Routage OpenAI/ChatGPT natif :** produit une valeur `prompt_cache_key`, à partir de
`metadata.user_id` lorsqu'il s'agit d'une chaîne ou, à défaut, d'un hachage du contenu système, ainsi qu'un en-tête `session_id`
pour l'affinité du cache, cet en-tête provenant uniquement d'une identité de session et jamais de la clé de repli partagée. La clé de repli dérivée du contenu système (utilisée seulement si un contenu système est présent) inclut aussi le modèle et l'intégralité des schémas d'outils.

**Calcul des jetons d'entrée :** Anthropic soustrait `cached_tokens` et `cache_write_tokens` de
`input_tokens`, les exposant comme `cache_read_input_tokens` et `cache_creation_input_tokens`.
Les journaux de requêtes les intègrent à `inputTokens`, les lectures étant enregistrées dans `cachedInputTokens` et
`cacheReadInputTokens`, et les écritures dans `cacheCreationInputTokens`. La page Utilisation présente séparément les lectures
et la création de cache séparément.

**`count_tokens` :** les modèles routés utilisent une approximation fondée sur le système sérialisé, les messages et les outils.
Les modèles Anthropic natifs accompagnés d'un identifiant `sk-ant-` transmettent la requête au véritable point de terminaison
Anthropic `/v1/messages/count_tokens`.

## Capture de débogage

`ocx debug claude on|off|status|reset`, `OCX_CLAUDE_DEBUG=1` ou `PUT /api/debug {"claude": true}`
contrôle la capture entrante. `GET /api/claude/inbound-debug` renvoie `{enabled, entries}` (le plus récent
premier, anneau de 20).

Chaque entrée enregistre : `at`, `endpoint`, `model`, `resolvedModel`, `stream`, `maxTokens`,
`thinkingType`, `thinkingBudgetTokens`, `outputConfigEffort`, `metadataKeys`,
les indicateurs `hasMetadataUserId` et `hasSystem`, la valeur brute `anthropicBeta`, ainsi qu'un HMAC de huit caractères pour
l'identifiant utilisateur ou système. **Aucun texte d'invite, objet brut ni hachage stable entre les entrées n'est enregistré.** La désactivation
du débogage Claude efface immédiatement l'anneau.

## Interface graphique (page Claude)

Le tableau de bord propose **Routage → Claude** pour Claude Code. Tous les réglages sont réunis sur une seule page ; **Claude Desktop** est un onglet distinct de **Routage**. La page présente les éléments dans cet ordre :

1. **First-party de la CLI Claude Code**, l’interrupteur du mode first-party de la CLI.
2. **Commencer**, avec `ocx claude` et le bloc d’environnement manuel.
3. **Général**, avec le mode rapide, le contexte automatique, le seuil de compactage et l’enregistrement automatique des sous-agents.
4. **Modèle auxiliaire en arrière-plan**, pour choisir le modèle des tâches en arrière-plan.
5. **Interception de modèles**, l’éditeur des règles `modelMap`.
6. **Modèles disponibles**, l’aperçu des alias du sélecteur `/model`.
7. **Routage Claude**, l’interrupteur général du routage, également présent sur la carte Claude de la vue d’ensemble de **Routage**.

La barre d’enregistrement reste visible en bas pendant le défilement. Elle indique **Aucune modification** ou **Modifications non enregistrées**. **Annuler les modifications** abandonne les réglages non enregistrés ; **Enregistrer** les applique. Les interrupteurs **Routage Claude** et **First-party de la CLI Claude Code** s’appliquent immédiatement : **Enregistrer** ne les modifie jamais.

`GET /api/claude-code` renvoie les valeurs par défaut effectives, la configuration, le registre des fenêtres de contexte, l'environnement effectif,
les identifiants de route, les alias et le port disponibles. `PUT /api/claude-code` applique une mise à jour partielle et conserve les
champs omis ; `null` réinitialise les valeurs de contexte, de liste de blocage et de seuil de compactage.

## Dépannage

**Claude Code indique « 0 recherche effectuée »** — Les versions actuelles traduisent les éléments Responses terminés
`web_search_call` en blocs Anthropic `server_tool_use` et `web_search_tool_result` appariés,
y compris `usage.server_tool_use.web_search_requests`. Mettez à jour opencodex si une ancienne version terminait
la recherche alors que Claude Code indiquait toujours zéro.

**Un service auxiliaire ne s'active pas** — Pour `backend: "openai"`, vérifiez que vous êtes connecté à ChatGPT et
qu'un fournisseur avec `authMode: "forward"` est actif. Pour `backend: "anthropic"`, vérifiez que le compte OAuth Anthropic
actif et stocké n'est pas marqué `needsReauth`. Une sélection explicite d'Anthropic sans ces identifiants
échoue volontairement de manière sûre.

**"Les connecteurs claude.ai sont désactivés"** — Un `ANTHROPIC_API_KEY` ou `ANTHROPIC_AUTH_TOKEN` est défini
dans votre shell. `ocx claude` s'abstient délibérément de définir `ANTHROPIC_API_KEY` ; si vous l'avez exportée,
supprimez-la de l'environnement. `ocx claude` injecte `ANTHROPIC_BASE_URL`, la découverte, le contexte automatique et les modèles configurés, mais jamais `ANTHROPIC_API_KEY`.

**Les modèles ne s'affichent pas dans le sélecteur de modèles** — Vérifiez que `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` est bien
défini (automatique avec `ocx claude`). Si vous souhaitez utiliser la passerelle, activez d'abord Messages sur la page API (`apiSurfaces.messages.enabled`) et vérifiez que le routage Claude est activé (`claudeCode.enabled` n'est pas `false`). Pour la liste des modèles, un réglage explicite de Messages est prioritaire. S'il est absent, le comportement hérité s'applique : la liste est activée sauf si `claudeCode.enabled` vaut `false`. `claudeCode.enabled` contrôle le routage indépendamment. Exécutez ensuite `ocx claude` pour actualiser le cache dans `~/.claude/cache/gateway-models.json`.

**Environnement obsolète après un changement de port** — Si le port du proxy a changé, les anciens shells peuvent conserver
une valeur `ANTHROPIC_BASE_URL` obsolète. Ouvrez un nouveau terminal ou réexécutez `ocx claude`.

**Plafond de contexte 200k malgré un grand modèle** — Sélectionnez la variante `[1m]` dans le sélecteur ou activez
le contexte automatique, activé par défaut. Si le sélecteur n'affiche aucune ligne `[1m]`, la fenêtre de contexte effective du modèle dans le catalogue
peut être inférieure au plancher fixe de 829 800 jetons.

**Nombre élevé de jetons provenant du chargement des compétences** — La compétence `claude-api` fournie (~136k jetons) se charge automatiquement
quand un modèle Claude est mentionné. Ce comportement est normal avec le transfert natif ; pour les modèles routés, opencodex la remplace
par défaut par un contenu minimal (`blockedSkills: ["claude-api"]`).

**Les sous-agents sont envoyés au mauvais modèle** — Les agents de la liste (`ocx-*`) utilisent les directives
`<!-- ocx-route: ... -->`, et non l'argument `model` de l'outil Agent. Vérifiez que la directive désigne la route voulue.
Utilisez `"haiku"` comme valeur de remplacement pour le modèle.

Dans `config.json`, `claudeCode.stabilizePromptCache: true` retire les notices Claude reconnues à la fin des instructions système sur les routes traduites. Les pieds de page reconnus de la forme `<total_tokens>N tokens left</total_tokens>` sont supprimés, même lorsqu’ils sont répétés. Les rappels TaskCreate sont toujours déplacés vers un dernier message utilisateur ; si seuls des pieds de page de tokens ont été retirés, aucun message d’entrée n’est ajouté. La valeur par défaut est `false`. Activez cette option seulement si ce changement de rôle convient à vos clients. Les exemples dans des blocs de code et le texte non reconnu sont conservés ; le transfert Anthropic natif reste inchangé. Sans métadonnées, la clé de cache suit les instructions stabilisées. Cette option ne crée pas une identité de conversation et ne garantit aucun succès du cache amont.

Sur toutes les routes Chat traduites, les rappels de l’historique conservent leur position dans la conversation, après les résultats d’outils encore attendus. L’ajout d’un rappel ne réécrit donc pas le prompt système initial, et une instruction placée au milieu de la conversation n’arrive plus avant les tours qu’elle était censée suivre. Le rôle porté par cet emplacement se décide séparément : un rappel part en `system`, sauf si le fournisseur enregistre `foldDeveloperRoleToSystem: false`, ce qui indique que le service en amont accepte le rôle `developer` et le transmet à la même position. Un service qui ne l’accepte pas répond `400 role 'developer' is not allowed` et le tour ne démarre pas, d’où le repli d’une destination non enregistrée. Ce comportement s’applique avec ou sans `stabilizePromptCache` ; le transfert Anthropic natif reste inchangé. La réutilisation du cache exige toujours une identité de session stable et un cache disponible en amont. Les changements des instructions ou outils antérieurs et la compaction de la conversation peuvent aussi affecter les succès du cache ; préserver l’ordre des rappels ne suffit pas à garantir sa réutilisation.

### `anthropicAccountPool.routes`

Les règles `anthropicAccountPool.routes` limitent la sélection et les reprises 429 aux comptes enregistrés du premier modèle correspondant lorsque le pool est activé. Sans compte éligible, la requête échoue localement; `fallback: true` autorise alors le pool ordinaire. Les règles ne prouvent pas l’accès du compte au modèle.

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` when the effective catalog window reaches the fixed 829,800-token floor, and only for a genuine 1M window on Anthropic Claude models and bare `claude-*` selectors; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

Explicit gateway selectors on a generated agent request take precedence over its legacy `ocx-route` fallback, even if the saved force setting changes after launch. For shell or settings overrides of generated roster agents, use an explicit gateway alias; bare Claude ids retain the older-client fallback behavior. Native aliases restore their bare model before the existing credential and model-map checks. Connected launches validate force targets against a fresh authenticated gateway catalog; failed discovery skips automatic force injection, and cached context windows alone never prove availability.

Uniquement avant toute sortie : Un HTTP 401 authentication_error (sans error.code) portant exactement le message « OAuth access token has been revoked. » marque le compte OAuth ayant envoyé la requête comme nécessitant une nouvelle connexion et efface ses affinités de session. Avant toute sortie, un compte disponible du même pool peut prendre le relais dans les limites existantes. Sans remplaçant, le 401 original est renvoyé et le compte reste exclu jusqu’à une nouvelle connexion. Les autres 401 gardent leur traitement actuel.
