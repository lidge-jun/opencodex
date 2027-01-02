---
title: Cycle de vie de la CLI
description: Commandes de configuration initiale, de démarrage, d’arrêt, de service, de diagnostic, de synchronisation et de mise à jour.
---

Ces commandes permettent d’installer, d’exécuter, d’examiner, de réparer et de mettre à jour le proxy opencodex local ainsi que son intégration à Codex.

## Configuration initiale

### `ocx init` · `ocx setup`

Assistant de configuration interactif (`setup` est un alias de `init`). Il demande un fournisseur (prédéfini ou personnalisé), une clé d’API (valeur littérale ou `${ENV}`), un modèle par défaut et le port du proxy, puis enregistre le tout dans `~/.opencodex/config.json`. Il peut également injecter le proxy dans `$CODEX_HOME/config.toml` (par défaut `~/.codex/config.toml`) et installer le shim de démarrage automatique de Codex.

## Cycle de vie du proxy

### `ocx start [--port <port>] [--socks5 [host:port] | --socks5-off]`

Démarre le serveur proxy, de préférence sur le port `10100`. La commande écrit l’état du PID et du port d’exécution, et refuse de démarrer une deuxième instance active. Lorsque le port préféré est occupé, `start` interroge le processus qui l’occupe puis s’arrête dans tous les cas : elle refuse de démarrer si un processus opencodex y répond et signale sinon que le processus est inconnu. Elle ne déplace jamais l’écouteur vers un autre port d’elle-même, car cela laisserait le premier proxy en cours d’exécution et redirigerait Codex vers le second. Un autre `--port` explicite est également refusé avec le même `OPENCODEX_HOME`, car les modes d’observation et de plafond écrivent tous deux dans le même journal de dépenses. Utilisez un `OPENCODEX_HOME` distinct pour une instance sœur indépendante ; `port: 0` ne sépare que l’attribution du port, pas l’état. Au démarrage, elle synchronise dans le catalogue Codex les modèles de chaque fournisseur. À l’arrêt, elle rétablit le fonctionnement natif de Codex, sauf si le proxy a été lancé comme service géré (`OCX_SERVICE=1`). Une instance sœur démarrée à côté d’un proxy déjà actif ne fait ni l’un ni l’autre, même lorsqu’elle est arrêtée avec `ocx stop` ou par un signal : elle ne sert que les requêtes directes sur son propre port, et Codex, Grok et Claude restent dirigés vers le proxy qui tournait déjà.

`--socks5` (par défaut `127.0.0.1:10808`) enregistre l’URL SOCKS5 dans `config.proxy` et achemine
les requêtes HTTP(S) sortantes dans un véritable tunnel SOCKS5. `--socks5-off` supprime uniquement
le proxy SOCKS5 enregistré et ne supprime pas un proxy HTTP. La valeur reste après `ocx update`,
car elle est stockée dans la configuration. L’URL peut contenir un nom d’utilisateur et un mot de
passe, mais les journaux de démarrage les masquent.

```bash
ocx start
ocx start --port 8080
ocx start --port 10100 --socks5
ocx start --socks5-off
```

### `ocx stop`

Si une instance sœur dessert un Remote Link enregistré, `ocx stop` vérifie l’instance et la propriété du Link et arrête uniquement ce processus. Le routage partagé est conservé.

Sous Windows x64, si WMI ne renvoie pas le propriétaire du processus associé au lanceur du service, OpenCodex peut vérifier le compte Windows et l’heure de création à partir d’un handle du processus en cours. Le processus continue de fonctionner si son propriétaire reste inconnu. Si l’erreur mentionne l’enregistrement dans le Planificateur de tâches, vérifiez-le avec `ocx service status`.

Un Link Child non supervisé supprime les intégrations de fichiers créées par le Link, puis restaure Codex natif et Grok avant de libérer son listener lors d’un signal, en revérifiant la connexion à chaque écriture. Les intégrations autonomes antérieures et les modifications de l’utilisateur sont conservées. Pendant cet arrêt par signal sans supervision, si le nettoyage des fichiers ou la restauration de Codex natif ou Grok est refusé, y compris en cas de propriété non vérifiable, le listener reste ouvert et la synchronisation est suspendue : réparez la configuration signalée, puis relancez `ocx stop`. Pour quitter le Home après un refus, `ocx disconnect --recover-config --yes` termine la récupération de la configuration et redémarre le Child restant en OpenCodex autonome. Un arrêt ou une récupération encore en cours continue de refuser le redémarrage. Un arrêt explicite vérifie que le Child dessert toujours la connexion Link enregistrée et prend en charge le verrou d’arrêt. Il nettoie ces fichiers avant d’arrêter le processus ou le service. Si la connexion enregistrée est invalide, a changé de propriétaire ou si le nettoyage est refusé, corrigez la connexion ou les preuves de propriété signalées, puis réessayez. Un ancien enregistrement de récupération qui empêcherait la restauration native refuse aussi l’arrêt avant la terminaison. Service/Desktop, sibling et transfert de redémarrage préservent les intégrations. Le Child ne diffère la restauration de Codex natif et de Grok que si un arrêt actif et vérifié du parent possède le reçu correspondant. Le Child nettoie les fichiers avec la synchronisation suspendue avant de libérer le listener. Un reçu ancien ou illisible ne suffit pas : le listener reste ouvert et les preuves de récupération sont conservées. Lors d’un `ocx stop` explicite, la restauration native est tentée après la sortie du Child ; un refus conserve les preuves de récupération et signale une restauration incomplète, avec le listener déjà arrêté. L’arrêt refuse le redémarrage avec `409 runtime_stopping`. Une terminaison forcée peut éviter le signal ; la restauration par `ocx stop` reste nécessaire.

La commande doit enregistrer son reçu de récupération avant de demander l’arrêt au gestionnaire du service ou au processus. Sous Linux, l’arrêt direct exige la prise en charge de pidfd par le noyau. Sous macOS, l’arrêt direct envoie un seul SIGTERM. Si l’arrêt direct échoue, consultez le terminal ou le superviseur du Child, corrigez le problème signalé, puis relancez `ocx stop`.

Si un Child de Remote Link exécute encore une version dépourvue du verrou d’arrêt, comme v2.100.4, la CLI actuelle refuse de l’arrêter. Pour conserver la connexion au Home :

1. Fermez Codex, Grok et les autres clients qui passent par le Child avant de libérer son port.
2. Arrêtez l’ancien processus avec son superviseur d’origine. Appuyez sur Ctrl+C dans son terminal s’il tourne au premier plan, utilisez Stop puis quittez l’application Desktop si elle le supervise, ou exécutez `ocx stop` depuis **l’ancienne installation** pour un service d’arrière-plan, y compris le Planificateur de tâches Windows.
3. Une fois le processus arrêté, exécutez `ocx stop` depuis **l’installation actuelle** avec le même `OPENCODEX_HOME` et les mêmes répertoires des clients. Cette étape termine le nettoyage des fichiers de routage et conserve la connexion. Gardez les clients fermés et corrigez les erreurs de restauration avant de continuer. Sous Linux, cette étape fonctionne aussi sans accès au gestionnaire utilisateur systemd si l’unité d’installation et les enregistrements d’installation du service sont absents et que les points d’accès locaux connus sont inactifs.
4. Démarrez la version actuelle avec `ocx start`, `ocx service start` pour un service installé ou l’application Desktop mise à jour si elle supervise le processus. Une fois le Child actif, exécutez `ocx sync --restart-codex`.

Arrête le proxy actif à partir de son PID, supprime le fichier de PID et rétablit le fonctionnement natif de Codex. Si un service d’arrière-plan géré est installé, `ocx stop` l’arrête d’abord afin qu’il ne puisse pas relancer le proxy. Le levier du proxy du tableau de bord Web, tiré jusqu’en bas dans la barre latérale, exécute la même opération (`POST /api/stop`) sur tous les backends, sauf le Planificateur de tâches Windows : le wrapper peut y relancer le proxy après la fin de la tâche, donc le tableau de bord refuse avec `respawnable_service`, ne modifie rien et vous demande d'exécuter `ocx stop`.

Un client natif qui ne peut pas prouver s’il dessert une connexion Link ou Hub refuse l’arrêt. Mettez à jour et redémarrez les anciens clients natifs via leur superviseur, puis réessayez. Sur un client hub connecté, `ocx stop`, y compris via l’API, conserve le routage Codex, le catalogue et la configuration Grok appartenant à la connexion ; `ocx start` les dessert de nouveau. L’arrêt explicite d’un Remote Link Child rétablit au contraire, si la restauration partagée réussit, le routage natif de Codex, le catalogue et les métadonnées de reprise sauvegardées, et supprime la configuration Grok gérée. La connexion Home enregistrée reste conservée ; `ocx disconnect` la supprime.

Pour réutiliser Home depuis Codex après cette restauration, lancez `ocx start` (ou `ocx service start` si un service est installé), puis `ocx sync --restart-codex`. Le démarrage seul ne réapplique pas le routage ; sync ne recrée pas le bloc Grok. Si l’appartenance de la connexion ne peut pas être confirmée avant l’arrêt du service, l’API d’arrêt renvoie HTTP 409 avec `sharedTeardown: "refused"` et laisse le proxy et le gestionnaire de service actifs. Attendez la fin de la connexion ou déconnexion en cours, puis réessayez.

### `ocx restart`

Lorsqu’un proxy est actif, demande précisément au PID et au port dont l’identité a été vérifiée de redémarrer sur place, attend la fin du drainage normal, puis vérifie qu’un autre PID d’exécution écoute sur le même port. Le routage géré et la supervision du service restent installés pendant toute l’opération. Une requête dont l’état est incertain est observée, et non rejouée comme lors d’une séquence distincte d’arrêt et de démarrage.

Si aucun proxy n’est actif, la commande revient au démarrage normal avec `ensure`. Si l’identité d’un processus à l’écoute ne peut pas être rattachée à un PID d’exécution — notamment avec un proxy antérieur à une mise à jour — le redémarrage échoue de manière sûre, sans repli sur `ensure` ni sur une séquence arrêt/démarrage. Après avoir confirmé que le processus vous appartient, utilisez `ocx stop` puis `ocx start` pour un proxy autonome. Pour un proxy géré par un service, utilisez `ocx stop` puis `ocx service start` afin de rétablir la supervision.

### `ocx ensure`

Vérifie de manière idempotente qu’un proxy d’arrière-plan est actif, puis synchronise son catalogue de modèles en direct. Si `codexAutoStart` vaut `false`, la commande indique que le démarrage automatique est désactivé et n’effectue aucune opération.

### `ocx restore [back]` · `ocx eject [back]`

Rétablit le fonctionnement natif de Codex **sans arrêter** le proxy : les lignes de configuration injectées et les entrées routées du catalogue sont supprimées, de sorte qu’une invocation simple de `codex` utilise de nouveau Codex directement. `eject` est un alias de `restore`.

Le catalogue restauré exclut les modèles natifs retirés, dont `gpt-5.3-codex-spark`,
que leurs identifiants soient nus ou qualifiés par un compte de confiance. Cette règle
s’applique avec ou sans sauvegarde ; la sauvegarde originale et les anciens choix de modèles
enregistrés par l’utilisateur sont conservés.

Ajoutez `back` à l’une ou l’autre forme pour rediriger une invocation simple de `codex` vers un proxy déjà actif, sans modifier le cycle de vie du proxy :

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai --yes`

Récupération explicite destinée aux anciennes versions de développement qui remappaient l’historique de Codex App avant l’ajout des sauvegardes réversibles. Fermez d’abord Codex si sa base de données d’historique est verrouillée.

Il s'agit d'un réétiquetage large et destructif : chaque fil contenant un message utilisateur et actuellement marqué `opencodex` passe à `openai`, `exec` est normalisé en `cli` et l'indicateur d'événement est activé. L'historique légitime d'un fournisseur dédié est également concerné. Sauvegardez l'état et n'exécutez la commande que si vous souhaitez cette portée complète.

La vérification préalable s’arrête avant le réétiquetage et signale `history_rollout_uninspectable` si l’historique d’un fil n’existe qu’au format `.jsonl.zst`, si le dernier enregistrement ne se termine pas par un saut de ligne ou si la lecture des 16 derniers Mio ne permet pas de déterminer le format des derniers enregistrements. Conservez les fichiers en place. Cette commande ne reconstruit pas l’index des conversations de l’application mobile.

### `ocx recover-history --ocx-compaction <thread-id> --yes`

Réparez l'historique d'une tâche compactée par un fournisseur routé avant de la reprendre avec Codex natif. La commande sélectionne exactement une tâche par UUID, enregistre d'abord une sauvegarde privée octet par octet, puis convertit uniquement l'état de compaction `ocx1:`/`ocx2:` propre à OpenCodeX en résumé ordinaire relisible par Codex natif. Le contenu chiffré natif et les autres tâches restent inchangés. Fermez la tâche sélectionnée avant d'exécuter la commande ; toute modification simultanée du rollout interrompt la récupération sans remplacer le fichier.

### `ocx uninstall` · `ocx remove`

Arrête le service et le proxy, supprime le service et le shim Codex, rétablit le fonctionnement natif de Codex, puis supprime la configuration locale d’opencodex uniquement si toutes les étapes de restauration ont réussi. `remove` est un alias de `uninstall`. Le nettoyage de la configuration exige les métadonnées de propriété créées par une installation récente ; les répertoires anciens ou partagés sont conservés.

Lorsque `ocx uninstall` s’exécute en tant que root ou depuis une invite Windows élevée (administrateur), il vérifie d’abord qu’aucun autre compte ne peut modifier le répertoire de configuration, les répertoires qui le contiennent ni aucun répertoire qu’il contient, et qu’aucun lien du répertoire de configuration ne mène en dehors de celui-ci (sous Windows, qu’il ne contient aucun lien). Si l’une de ces vérifications échoue, la désinstallation s’arrête avant toute modification et en indique la raison. Lancez `ocx uninstall` avec le compte propriétaire du répertoire de configuration, sans `sudo` ni droits d’administrateur, ou réservez ces répertoires à ce compte et supprimez ces liens, puis relancez la commande. Sous Windows ARM64, où opencodex ne peut pas savoir si l’invite est élevée, la même vérification s’applique ; si elle ne peut pas aboutir, arrêtez opencodex et supprimez vous-même le répertoire de configuration.

Une entrée enregistrée dont un répertoire parent dans le répertoire de configuration est un lien (lien symbolique ou jonction) est laissée en place et listée parmi les chemins restants, et l’exécution se termine par une désinstallation partielle. Remplacez ce lien par le répertoire réel ou supprimez-le, puis relancez `ocx uninstall` pour terminer.

Si une modification de la configuration d’un client a été interrompue et ne peut pas être réglée, par exemple parce que le répertoire du client est absent ou qu’une version plus récente d’opencodex l’a faite, la désinstallation conserve le répertoire de configuration et indique le client et la raison. Consultez [Modifications interrompues](/fr/guides/integrations/#interrupted-changes) pour terminer chaque cas sans risque.

## État et santé

### `ocx status [--json]`

Affiche un résumé de diagnostic en lecture seule : PID du proxy, accessibilité de `/healthz`, URL du tableau de bord, chemin de configuration, fournisseur par défaut, réglage du démarrage automatique de Codex, état du service, état du shim et répertoire Codex effectif expurgé. Seule la signature explicite et hautement fiable du répertoire d’exécution Windows Orca ajoute un avertissement exploitable lorsqu’il diffère du répertoire de Codex App ; la commande ne modifie jamais `CODEX_HOME` automatiquement.

Après le résumé des connexions OAuth, la sortie destinée aux utilisateurs comprend aussi un bloc **OAuth health** : `OAuth health:
ok` lorsque tous les comptes connus sont sains, ou `OAuth health: warning` accompagné d’une ligne expurgée pour chaque compte en anomalie (fournisseur, identifiant de compte masqué, état tel qu’une réauthentification requise, une limitation de débit ou de quota, ou un conflit d’actualisation), ainsi que d’une indication facultative `Action:`. Les identifiants de compte sont masqués ; les jetons et adresses électroniques ne sont jamais affichés. Le contrat `--json` n’inclut pas encore ce bloc de santé.

```bash
ocx status
ocx status --json
```

Exemple de structure abrégée :

```json
{
  "schemaVersion": 1,
  "proxy": {
    "running": false,
    "pid": null,
    "health": {
      "ok": false,
      "url": "http://127.0.0.1:10100/healthz",
      "message": "unreachable"
    }
  },
  "dashboard": {
    "url": "http://localhost:10100/"
  },
  "paths": {
    "config": "/Users/example/.opencodex/config.json",
    "pid": "/Users/example/.opencodex/ocx.pid",
    "runtime": "/path/to/bun"
  },
  "runtime": {
    "source": "bundled"
  },
  "codexHome": {
    "effectiveCodexHome": "C:\\Users\\[USER]\\.codex",
    "appCodexHome": "C:\\Users\\[USER]\\.codex",
    "mismatch": false,
    "warning": null,
    "action": null
  },
  "codexAutostart": true,
  "defaultProvider": "openai",
  "service": {
    "summary": "not installed (logs: /Users/example/.opencodex/service.log)"
  },
  "codexShim": {
    "summary": "Codex autostart shim: not installed"
  }
}
```

L’objet réel comprend également `listen` (port, nom d’hôte, source du runtime et de la configuration), les diagnostics de chargement de la configuration et les diagnostics du plug-in Codex intégré. Le schéma JSON est uniquement extensible : de futures versions peuvent ajouter des champs, mais les champs existants doivent rester stables. Les clés d’API, jetons OAuth, en-têtes d’autorisation, contenus de requêtes, adresses électroniques et identités de compte en sont volontairement exclus.

La lecture en direct laisse la sonde de service à durée limitée se terminer : jusqu’à 6,5 secondes sous macOS/Linux et 16,5 secondes sous Windows lorsque le cache de diagnostic est vide ou expiré. Les lectures depuis le cache renvoient rapidement leur résultat. Lorsqu’un diagnostic se termine sans nouveau résultat ou dépasse cette attente, les lectures des cinq minutes suivantes n’attendent plus : elles renvoient immédiatement le dernier résultat, marqué comme périmé, pendant que le diagnostic continue en arrière-plan ; un hôte qui dépend du routage local peut donc signaler brièvement `at-risk` jusqu’à l’arrivée d’un nouveau résultat. Un nouveau résultat rétablit l’attente ; l’enregistrement des paramètres ne la rétablit pas. En cas de dépassement du délai, la commande se replie toujours sur les diagnostics locaux ; un `/healthz` sain ne suffit pas à confirmer que la protection contre les redémarrages est active.

### `ocx health [--json]`

Vérifie l’identité du proxy actif. La sortie destinée aux utilisateurs indique le PID et le port ; `--json` produit `{ok, pid, port}`. La commande renvoie 0 uniquement lorsque le proxy est sain, et 1 dans le cas contraire, ce qui permet de l’utiliser comme sonde de service.

### `ocx ready [--json] [--wait [--timeout <seconds>]]`

Vérifie l’état de préparation après synchronisation au moyen du point de terminaison non authentifié `GET /readyz`. Il renvoie `200` lorsque le service est prêt, ou `503` avec `Retry-After: 1` pour les états `pending` et terminal `failed`. Son identité HTTP expurgée est `{service, version, uptime, pid, port, status, protocol, minimumClientProtocol, managementUrl, features}`. `protocol` est la version courante du protocole distant du hub, `minimumClientProtocol` la plus ancienne version cliente compatible et `managementUrl` l’origine canonique de gestion visible par le navigateur. Les anciens proxys dépourvus de `/readyz` échouent de manière sûre avec l’état `unreachable` ; `/healthz` mesure la disponibilité du processus, et non son état de préparation.

Par défaut, la commande effectue une seule sonde. Avec `--wait`, elle interroge le service jusqu’à ce qu’il soit prêt ou jusqu’à l’expiration du délai, mais s’arrête immédiatement si elle observe l’état terminal `failed`. Le délai par défaut est de 45 secondes. `--timeout <seconds>` exige `--wait` et accepte un entier positif compris entre 1 et 300. La sortie JSON de la CLI est `{ready, status, pid, port}`, où `status` vaut `ready`, `pending`, `failed` ou `unreachable`. Les codes de sortie sont 0 si le service est prêt ; 1 s’il n’est pas prêt, reste en attente, échoue, dépasse le délai ou est inaccessible ; et 64 si les arguments sont invalides.

Si le message de démarrage du proxy indique que le répertoire de Codex est introuvable, lancez Codex une première fois ou faites pointer `CODEX_HOME` vers le répertoire déjà initialisé par Codex. Exécutez ensuite `ocx sync`. Une synchronisation réussie rétablit le routage, mais l’état `failed` conserve le résultat du démarrage du processus en cours. Redémarrez le proxy et exécutez `ocx ready` pour vérifier le nouveau processus.

Pour un service installé avec la CLI, utilisez les valeurs enregistrées de `CODEX_HOME` et `OPENCODEX_HOME`. Si une ancienne définition du service omet ces chemins, exécutez une fois `ocx service repair` avec ces valeurs. Initialisez le répertoire de Codex si nécessaire, exécutez `ocx sync`, puis redémarrez le service. Si l’application de bureau gère le proxy, redémarrez-le depuis celle-ci.

Pour déplacer le service CLI vers un autre répertoire Codex existant, exécutez `ocx service uninstall` avec les paramètres d’origine. Si le service est supprimé mais que la restauration de Codex natif échoue, corrigez l’erreur signalée et exécutez `ocx restore` avec ces mêmes paramètres.

Sous Windows, si l’échec de la restauration laisse un nettoyage en attente, exécutez `ocx stop` depuis l’installation concernée avec les répertoires d’origine avant d’en changer. Tant que ce nettoyage reste en attente, `ocx update` refuse de remplacer le paquet.

Une fois la désinstallation et la restauration réussies, conservez `OPENCODEX_HOME`, sélectionnez le nouveau `CODEX_HOME` et exécutez `ocx service install` avec le backend et les options d’origine. Avec les nouveaux paramètres, exécutez `ocx sync` et vérifiez le résultat avec `ocx ready`. En cas d’échec du démarrage, suivez les étapes de récupération ci-dessus.

### `ocx doctor`

Exécute des diagnostics en lecture seule sur l’environnement et la connectivité : chemins d’état et type de système de fichiers, installations doubles sous WSL, environnement et configuration du proxy, accessibilité de ChatGPT, avertissements liés au plug-in Codex et à la configuration du projet, ainsi que migration d’historique en attente. La section consacrée au répertoire de Codex App détecte également le cas précis où le répertoire d’exécution Windows Orca ne correspond pas et, le cas échéant, explique la migration du service. Les chemins affichés masquent le nom d’utilisateur du système d’exploitation. La commande doctor propose des réparations, mais ne les applique pas, à une exception près sous Windows : la section **Private files** rétablit les autorisations d’un fichier écrit par OpenCodex lorsque Windows refuse de l’ouvrir. Le contenu n’est jamais modifié. Pour les détails, consultez la page (en anglais) [Windows File Permissions](/troubleshooting/windows-acl-timeouts/#a-private-file-cannot-be-opened).

La section **OAuth reliability** indique si le stockage des identifiants est accessible en écriture, si les fichiers d’opération unique et de verrouillage nécessaires à l’actualisation peuvent être créés sous `OPENCODEX_HOME`, et quels comptes OAuth ou du pool Codex sont en anomalie, avec des identifiants expurgés et une action de récupération `Action:`. Elle confirme également de manière statique que le chemin de transmission Codex ne fabrique pas de métadonnées de client officiel. La commande doctor ne modifie jamais le contenu des identifiants. En dehors des autorisations de fichiers Windows décrites ci-dessus, elle n’applique aucune réparation.

## Synchronisation du catalogue

### `ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]` <span id="ocx-sync---restart-codex---restart-app-server-only"></span>

Sur un Home Remote Link, après la validation et l’enregistrement d’un catalogue à jour, `ocx sync` synchronise aussi les Enfants liés admissibles. `--local-only` désactive cette propagation. `--json` produit un seul document `ocx.sync.fanout/1` contenant le résultat du Home et l’état de chaque Enfant ; un Enfant ignoré indique la raison. Le code de sortie non nul du Home est renvoyé sans modification. Si le Home réussit, un Enfant connecté ignoré pendant la propagation, en échec ou en délai dépassé, ou un registre de liens illisible, entraîne le code de sortie 6. Les exclusions intentionnelles, comme les liens initiés par le client et `--local-only`, conservent leur comportement ; les Enfants connectés ignorés reçoivent une indication `hint`. En mode texte, le registre illisible produit un message sans chemin. Le code 7 est réservé à une mise à jour en cours. Si la synchronisation du Home lève une erreur en mode JSON, stdout conserve un seul document et stderr fournit un diagnostic assaini. Les liens exclus par `--child` (`not-selected`) et les Enfants occupés par une opération d’Enfant (`child-busy`) sont aussi des exclusions intentionnelles sans code 6 ; un redémarrage d’Enfant demandé qui n’a pas eu lieu avec certitude produit le code 6.

La propagation ne demande aucun redémarrage de Codex sur un Enfant, sauf si vous passez `--restart-children` (les app-servers) ou `--restart-children=codex --yes` (l’application Codex Desktop, ce qui met fin aux conversations en cours et nécessite une session de bureau ouverte sur cette machine). Le Home synchronise d’abord chaque Enfant sélectionné, relit l’activité de cet Enfant, puis envoie le redémarrage dans une seconde synchronisation épinglée. Il saute le redémarrage, jamais la synchronisation, pour un Enfant qui relaie une requête de modèle à ce moment (`restart-skipped:link-active`) ou dont il ne peut pas lire l’activité (`restart-skipped:activity-unknown`), pour les Enfants Windows (`restart-skipped:windows`) et pour `ocx-child` (`restart-unsupported:ocx-child`), puis quitte avec le code 6. Un lien dont le type d’Enfant n’est pas enregistré reçoit tout de même l’option de redémarrage lors de cette seconde synchronisation ; c’est ainsi que le Home apprend qu’il exécute `ocx-child`, qui ignore l’option. Si le redémarrage n’a pas pu être envoyé, ou a été envoyé sans résultat connu, la ligne de l’Enfant indique `restart-not-run` ou `restart-result-unknown` et le code de sortie est aussi 6. Comme pour `ocx link restart-codex`, cette protection est au mieux : une requête qui démarre entre cette lecture et le redémarrage peut encore être interrompue. `--child <linkId>` (répétable) limite la propagation à ces liens ; les autres sont signalés `not-selected`. Un Enfant occupé par une opération d’Enfant, comme `ocx link update`, est ignoré avec `child-busy`. La synchronisation épinglée de l’Enfant peut néanmoins redémarrer son propre runtime client OpenCodex après l’application de réglages Home modifiés. Si le Home interrompt son processus SSH local après un délai dépassé, une synchronisation distante déjà lancée peut continuer sur l’Enfant.

> **Enfant Remote Link :** sur un enfant `ocx` complet, `ocx sync` applique aussi les réglages Codex du Home et redémarre le runtime client s'il a démarré avant cette application ; si ce redémarrage échoue, l'ancien runtime continue de servir et la commande quitte avec un code non nul. Sur un hôte léger `ocx-child`, `ocx-child sync` démarre `ocx-child serve` s'il est absent, le relance lorsque `runtimeStartedAt < lastApplyAt` et publie la parité au mieux hors mode `stale` (un échec de relance arrête l'ancien relais et quitte avec un code non nul sans redémarrer Codex Desktop ni `app-server`, qu'il faut relancer séparément). Les champs de `ocx status --json` (ou `ocx-child status --json`) sur l'enfant et `ocx link status --json` sur le Home sont décrits dans [Remote Link apply parity](/reference/cli/lifecycle/#remote-link-apply-parity) (en anglais). Sur le Home, `ocx link check (--link-id <id> | --all)` lit la version installée et la voie de mise à jour de chaque enfant doté d’une installation complète et ajouté par le Home via `ocx update --plan` par SSH (60 secondes pour le calcul du plan, sans rien installer). Pour un `ocx-child` ajouté par le Home sous macOS ou Linux, le Home lit l’état par SSH. Il enregistre la version uniquement si le relais de ce lien exécute la version publiée installée. Elle reste inconnue pour une compilation locale ou en cas de doute. Le Home ne vérifie pas par SSH les liens ouverts depuis l’enfant ni les installations `ocx-child` sous Windows. `ocx link status --json` ajoute un bloc `child` à chaque ligne ; voir [Child install, catalog and activity](/guides/remote-link/#child-install-catalog-and-activity) (en anglais). `ocx link sync`, `ocx link restart-codex --yes` et `ocx link update --yes` lancent sur les installations complètes compatibles des tâches de synchronisation, de redémarrage de Codex et de mise à jour, et affichent le document `ocx.link.child-job/1`. Un `ocx-child` accepte la synchronisation. Le Home ne peut pas y redémarrer Codex. Sur macOS et Linux, l’opérateur peut demander le remplacement du binaire. Sous Windows, le propriétaire doit intervenir. Voir [Operating Children from the Home](/guides/remote-link/#operating-children-from-the-home) (en anglais). `ocx link policy` lit ou modifie la politique des enfants du Home ; la propagation automatique du catalogue est activée par défaut et synchronise les enfants éligibles par SSH après un changement du catalogue du Home ; voir [Automatic catalog fan-out and the Child policy](/guides/remote-link/#automatic-catalog-fan-out-and-the-child-policy) (en anglais).

Un redémarrage explicitement demandé a également lieu après une modification de `config.toml` validée et enregistrée, même si les octets du catalogue et du cache restent identiques. Une opération sans changement de configuration, un refus, une validation préalable ou une écriture annulée ne le déclenche pas. Sans option de redémarrage, sync ne redémarre jamais Codex automatiquement.

Récupère la liste active des modèles de chaque fournisseur configuré et réinjecte le catalogue fusionné dans Codex. Exécutez cette commande après l’ajout d’un fournisseur ou pour actualiser les modèles disponibles.

Avant la découverte des fournisseurs ou le remplacement du catalogue et du cache, `ocx sync` vérifie que la configuration Codex gérée peut recevoir l’injection. Si cette validation refuse la configuration, la commande renvoie un code non nul, affiche la cause précise sur stderr et laisse le catalogue ainsi que le cache existants inchangés. `ocx restore back` effectue la même vérification préalable sans écriture avant de réactiver le routage.

Si des processus Codex `app-server` de longue durée sont encore actifs, `ocx sync` avertit qu’ils peuvent continuer à servir l’ancienne liste de modèles conservée en mémoire, même après la mise à jour de `opencodex-catalog.json` / `models_cache.json`. Ajoutez `--restart-codex` pour redémarrer les processus `codex … app-server` et `codex-code-mode-host` correspondants **et** quitter puis relancer entièrement l’application Codex Desktop, sous macOS, Linux et Windows, afin que le sélecteur de modèles relise le catalogue. Les conversations en cours se terminent. La recherche générale `pkill -f codex` est volontairement évitée.

`--restart-desktop-app` est un alias déprécié de `--restart-codex`. Il fonctionne encore, affiche un avis de dépréciation, et n’est pas limité à Windows.

`--restart-app-server-only` rétablit le comportement étroit d’avant : `SIGTERM` uniquement aux processus app-server et code-mode-host correspondants appartenant à l’utilisateur actuel, l’application Desktop restant ouverte. Les tours actifs peuvent encore être interrompus. Combiné avec `--restart-codex` ou `--restart-desktop-app`, c’est la portée étroite qui l’emporte, car perdre des conversations en cours est irrécupérable, contrairement à un sélecteur périmé.

Lorsque la commande s’exécute depuis l’application Codex, le redémarrage est confié à un assistant détaché et cette session se termine avec l’application.

**Synchronisation épinglée.** `ocx sync --expect-link <linkId>` (enfant Remote Link) et `ocx sync --expect-hub-key <apiKeyId>` (client hub) ne synchronisent que si cette machine est toujours connectée à ce lien ou avec cette clé. Sinon, rien n'est modifié, les fournisseurs locaux ne sont pas synchronisés, la commande quitte avec le code 5 et la dernière ligne de stderr est `{"phase":"child_link_mismatch"|"hub_client_mismatch","reason":...}`. Un drapeau mal formé ou répété quitte avec le code 2. Détails : [référence anglaise](/reference/cli/lifecycle/#sync-only-from-the-expected-home---expect-link-and---expect-hub-key).

### `ocx sync-cache [--restart-codex] [--restart-app-server-only]`

Invalide le cache local du sélecteur de modèles de Codex afin qu’il soit reconstruit à partir du catalogue opencodex actif. Le même avertissement concernant un `app-server` obsolète et les mêmes options de redémarrage que pour `ocx sync` s’appliquent.

### `ocx catalog pull <https-url> [--auth-env <NAME>] [--json] [--restart-codex] [--restart-app-server-only]`

Installe un catalogue complet servi par le point de terminaison `/v1/catalog` d'une autre instance
OpenCodex, puis synchronise `models_cache.json`. L'URL doit être en HTTPS ; le HTTP est accepté
uniquement en loopback. Les identifiants intégrés à l'URL, les requêtes, les fragments, les
redirections, les réponses trop volumineuses et les catalogues invalides sont refusés avant toute
écriture locale. L'authentification est facultative et lue uniquement par référence à une variable
d'environnement (`--auth-env`), jamais depuis argv.

Les requêtes HTTP en loopback sont refusées avant l’ajout des en-têtes d’authentification ou tout envoi si `HTTP_PROXY` ou `http_proxy` s’applique sans exception correspondante dans `NO_PROXY` ou `no_proxy`. `ALL_PROXY`/`all_proxy` et les paramètres limités à `HTTPS_PROXY`/`https_proxy` ne déclenchent pas cette restriction HTTP ; l’acquisition de catalogues en HTTPS reste autorisée. Le message de refus ne contient ni l’adresse du proxy ni le jeton d’authentification. Les valeurs non vides de `http_proxy` et `no_proxy` ont priorité sur `HTTP_PROXY` et `NO_PROXY`, respectivement. Pour des exceptions compatibles avec Bun, utilisez des noms d’hôte, des entrées `host:port` correspondantes, des adresses IPv6 entre crochets comme `[::1]`, ou `*`, sans URL, chemin ni préfixe `*.`.

Le catalogue et le cache sont écrits sous le verrou de catalogue Codex partagé ; un échec préserve
les derniers fichiers valides connus. Des octets identiques constituent une non-opération qui
préserve les mtimes. `--restart-codex`, `--restart-app-server-only` et l'alias déprécié
`--restart-desktop-app` ont ici le même sens que pour `ocx sync` et `ocx sync-cache`, et ne
s'appliquent qu'après une écriture réelle. Les requêtes conditionnelles `ETag` ne font pas partie
de cette commande. Voir la [référence anglaise](/reference/cli/lifecycle/) pour l'enveloppe
`--json` complète et les codes de sortie.

## Service d’arrière-plan

### `ocx service [install|repair|restart|start|stop|status|uninstall|remove]`

Exécute opencodex comme service d’arrière-plan géré à l’ouverture de session — **launchd** sous macOS, **unité utilisateur systemd** sous Linux et **Task Scheduler** sous Windows — qui démarre automatiquement à la connexion et redémarre après un plantage. Les services définissent `OCX_SERVICE=1` afin qu’un redémarrage ne réécrive pas inutilement la configuration Codex.

Les installations via le Planificateur de tâches Windows utilisent une priorité de processus normale (`Priority=4`).
L’ancienne priorité d’arrière-plan (`7`, également la valeur par défaut si le paramètre est omis) peut retarder les réponses
aux contrôles de santé en cas de contention CPU : la zone de notification affiche alors Offline même si le processus fonctionne.
Après la mise à jour, exécutez `ocx service repair` pour migrer cette priorité enregistrée et redémarrer le service.
Une confirmation UAC peut être nécessaire. Une priorité déjà normale ou haute ne déclenche pas, à elle seule, de réenregistrement.

Sous Linux, l’unité systemd invoque le premier fichier `ocx` ordinaire et exécutable trouvé dans `PATH`
au moment de l’installation, plutôt que les chemins Bun et CLI à l’intérieur de l’arborescence du paquet
installé. Les gestionnaires de versions comme **mise** et **asdf** installent dans un répertoire
versionné et suppriment l’ancien lors d’une mise à niveau ; leur shim stable permet à l’unité de
continuer à résoudre. Les checkouts de source sans lanceur `ocx` conservent la forme directe Bun + CLI.
Un `OPENCODEX_BUN_PATH` de confiance choisi avant le démarrage de Bun est conservé à travers le shim ;
les chemins du Bun embarqué dans le paquet sont redécouverts après les mises à niveau.

Sous macOS, launchd utilise à la place les chemins Bun et CLI propres au paquet choisis lors de
l’installation ou de la réparation. Cela empêche un shim PATH mutable de recevoir le jeton d’API du
service et l’environnement de proxy configuré lors d’un redémarrage ultérieur. Après la mise à niveau
d’une installation gérée par un gestionnaire de versions, exécutez `ocx service repair` pour
actualiser ces chemins avant de redémarrer le service.

L’agent macOS utilise `ProcessType=Interactive` pour éviter les limitations CPU et I/O de la classe daemon par défaut et préserver la réactivité des contrôles de santé sous charge. Après la mise à niveau d’une installation existante, exécutez `ocx service repair` pour appliquer également cette politique.

Une définition dont le chargement reste non confirmé demeure en attente entre les réparations, même après un changement de jeton. L’enregistrement n’est retenté que lorsque le contrôle initial de launchd est possible ; une session graphique peut être nécessaire. Toute sauvegarde originale créée avec succès est conservée jusqu’à ce qu’un bootstrap soit accepté et qu’une sonde confirme la tâche correspondante. La création de sauvegarde est effectuée au mieux ; une installation neuve n’a pas de définition précédente.

Si le contrôle initial de launchd est illisible, repair s’arrête avant d’écrire un nouveau plist ou une sauvegarde. Si le bootstrap d’une définition modifiée est refusé et que l’état reste vérifiable, repair tente de restaurer la définition précédente. Si la sonde immédiatement après le bootstrap ne peut pas lire l’état, aucune éviction ni restauration supplémentaire n’est tentée : un bootstrap accepté signale un rechargement non vérifié avec un avertissement, tandis qu’un bootstrap refusé échoue. Pour une définition inchangée, un kickstart de récupération réussi suivi d’une sonde illisible peut encore entraîner une nouvelle éviction. Avant de réessayer, inspectez la tâche avec `launchctl print gui/$(id -u)/com.opencodex.proxy`. Une installation neuve supprime les fichiers de récupération orphelins ; la désinstallation complète les supprime même sans plist. Le nettoyage d’une installation neuve, du marqueur d’attente et d’une désinstallation ignore seulement les fichiers déjà absents ; les autres erreurs font échouer cette étape sans supprimer l’état d’installation. Une fois une réparation vérifiée et son état écrit, la suppression de la sauvegarde `.prev` est effectuée au mieux ; son échec ne transforme pas la réparation en échec.

Les définitions installées avant ce changement portent encore les anciens chemins versionnés et ne
peuvent pas migrer d’elles-mêmes — une fois l’ancien exécutable supprimé, aucun code opencodex ne
s’exécute pour le réparer. Exécutez `ocx service repair` une fois après la mise à niveau. Les
démarrages du service Linux suivent alors le lanceur ; la réparation macOS écrit les nouveaux chemins
du paquet dans la définition launchd. Un proxy déjà en cours d’exécution n’est pas remplacé par une
mise à niveau externe : lorsque la CLI installée est plus récente que le proxy en cours, exécutez
`ocx service restart` pour que la nouvelle version serve. Sous macOS, `repair` ne suffit pas dans ce
cas : la définition n’a pas changé, et une réparation qui ne change rien ne recharge rien. Si c’est le
proxy qui est plus récent, vérifiez l’installation de la CLI et le `PATH` comme décrit sous
[`ocx status`](#ocx-status---json).

| Sous-commande | Action |
| --- | --- |
| aucune | Installe et démarre le service s’il est absent ; sinon, applique `repair` au service existant. Une définition Task Scheduler Windows saine est réutilisée ; une définition obsolète peut être réenregistrée et nécessiter une élévation. |
| `install` | Crée et démarre le service. Sous Windows, le Planificateur de tâches tente d’abord d’enregistrer la nouvelle tâche avec les droits actuels. |
| `repair` | Actualise sur place un service installé. Sous macOS, le gestionnaire n’est rechargé que lorsque quelque chose a changé : une tâche saine et inchangée continue donc de s’exécuter et la réparation n’est pas une interruption. Sous Linux et Windows, le service est redémarré ; une définition Task Scheduler Windows saine est réutilisée, tandis qu’une définition obsolète peut être réenregistrée et nécessiter une élévation. |
| `restart` | La même actualisation, avec un redémarrage garanti sur toutes les plateformes. Sous macOS, une tâche inchangée déjà chargée est relancée (kickstart) sur place. N’est pas un alias de `repair`. |
| `start` | Démarre un service installé. |
| `stop` | Arrête le service et rétablit le fonctionnement natif de Codex. |
| `status` | Affiche les diagnostics du service et du proxy, ainsi que les chemins des journaux. |
| `uninstall` | Supprime le service et rétablit le fonctionnement natif de Codex. |
| `remove` | Alias de `uninstall`. |

```bash
ocx service
ocx service install
ocx service repair
ocx service restart
ocx service status
ocx service uninstall
```

Sous Windows, un `ocx service` nu n'exécute le chemin d'installation qu'après avoir prouvé l'absence à la fois du Task Scheduler et de WinSW. Si l'une des requêtes de statut est inconcluante, il refuse d'enregistrer quoi que ce soit et demande d'exécuter `ocx service status` ; n'utilisez un `ocx service install` explicite qu'après avoir confirmé l'absence.

Avant de signaler une réussite, `install`, `start` et `repair` vérifient, sur les trois plateformes, qu’un proxy répond effectivement sur le port inscrit dans le service installé. Elles attendent jusqu’à 20 secondes, puis affichent le port utilisé :

```text
✅ opencodex service installed and serving on port 10100.
```

Si aucun processus ne répond, elles affichent un avertissement et **renvoient un code non nul** :

```text
⚠️  Service installed, but no proxy answered on port 10100 within 20s.
   The manager registered the job; that is not the same as serving.
   Log:       ~/.opencodex/service.log
   Meanwhile: ocx start   (serves in the foreground)
```

Dans ce cas, un code non nul signifie *enregistré, mais non opérationnel*, et non *non installé*. Le gestionnaire de services a accepté la tâche, mais le proxy n’a jamais ouvert le port. Consultez le journal indiqué et utilisez `ocx start` pour servir temporairement au premier plan.

`ocx service status` distingue les trois mêmes états au lieu d’afficher la sortie brute du gestionnaire :

```text
✅ installed and loaded (launchd; logs: …)
   Serving on port 10100.
```

```text
⚠️  installed and loaded (launchd; logs: …)
   Registered, but no proxy is answering on port 10100.
   launchd is running an OLDER plist than the one on disk.
   Fix:    launchctl bootout gui/$(id -u)/com.opencodex.proxy && ocx service repair
   Log:    ~/.opencodex/service.log
   Repair: ocx service repair
   Meanwhile: ocx start           (serves in the foreground)
```

La commande n’affiche plus la ligne brute `launchctl list` / `systemctl status`, qui présentait une tâche enregistrée de la même manière qu’elle serve effectivement, n’écoute sur aucun port ou utilise une ancienne définition. La ligne `Diagnostics:` contient toujours le chemin du journal et toute détection de chemin périmé inscrit dans le service.

Sous Windows, le moteur du planificateur conserve sa sortie d’état plus détaillée, qui distinguait déjà l’enregistrement dans Task Scheduler de l’accessibilité du proxy.

Sous macOS, cette vérification couvre aussi un échec plus subtil : `launchctl load` peut signaler une erreur sur stderr tout en renvoyant 0. Auparavant, un chargement manqué pouvait donc laisser launchd exécuter une **ancienne** version de la définition du service alors que la commande affichait une coche. `install` échoue désormais explicitement dans ce cas et indique la commande `launchctl bootout` qui supprime la tâche obsolète.

Sous Windows, `ocx service status` distingue l’enregistrement dans Task Scheduler de l’accessibilité du proxy OpenCodex dont l’identité a été vérifiée. Il n’affiche pas le tableau localisé de `schtasks`, afin que le résumé reste lisible quelle que soit la page de codes Windows.

Lors d’une première installation avec le Planificateur de tâches Windows, la CLI tente d’enregistrer la tâche avec les droits actuels. En cas de refus d’accès, exécutez `ocx service install --scheduler` dans PowerShell en tant qu’administrateur, ou utilisez `ocx service install --scheduler --allow-uac` pour autoriser Windows à demander une élévation. Sans cette option, ni l’enregistrement ni le nettoyage après un échec ne déclenchent de demande UAC. Si la procédure d’annulation tente de supprimer la tâche et peut vérifier le résultat, la CLI indique si la tâche est toujours enregistrée. Après tout échec d’installation, vérifiez `ocx service status` avant de réessayer. Cette option est réservée à la commande explicite `service install` avec le Planificateur de tâches. L’élévation reste soumise à approbation et l’installation peut échouer.

Si la tâche OpenCodex est absente du Planificateur de tâches Windows, elle est enregistrée sans `/f`. Si le refus d’accès est reconnu, `ocx service install` le signale sans afficher de demande UAC. Choisir **Installer** pour le Planificateur de tâches dans le tableau de bord lance `ocx service install --allow-uac` et autorise la CLI à demander une élévation si Windows refuse l’enregistrement.

Lorsqu’il remplace sa propre tâche avec `/f`, OpenCodex peut aussi interpréter le code de sortie 1 comme un refus d’accès s’il confirme que le processus s’exécute sans élévation. Seule l’action **Installer** peut déclencher une nouvelle tentative d’élévation depuis le tableau de bord. L’action **Réparer** gère elle-même l’élévation.

Lorsque l’absence de la tâche OpenCodex est confirmée, l’enregistrement et toute approbation UAC nécessaire précèdent l’arrêt d’un proxy existant. Le fichier XML d’enregistrement unique est préparé dans un répertoire privé aux ACL renforcées, en dehors de la racine de configuration OpenCodex, puis la tâche est enregistrée sans être exécutée. Ce n’est qu’après la réussite de cet enregistrement qu’OpenCodex supprime le fichier XML, exige des métadonnées de propriété pour une racine de configuration réellement nouvelle, arrête l’ancien processus à l’écoute, supprime et revérifie de manière bornée toute inscription WinSW native, publie les artefacts du service et démarre la tâche planifiée.

Ainsi, l’annulation ou le refus de l’UAC, comme l’impossibilité de revendiquer une nouvelle racine en toute sécurité, laisse en place le proxy fonctionnel et son routage Codex. Les inscriptions existantes ou conflictuelles continuent d’échouer de manière sûre au lieu d’être supprimées dans le cadre d’une annulation approximative.

Si le démarrage signale `another process owns the runtime mutation lease` ou si `ocx service status` affiche `Runtime mutation lease busy`, le bail bloque le démarrage ou les modifications du service, même lorsque le proxy ne tourne pas. Le message indique le chemin du verrou, le PID enregistré, si ce PID est encore actif, le nom de l’exécutable lorsqu’il est disponible et l’âge du bail. L’identité du processus n’est pas vérifiée : le PID a pu être réutilisé, si bien que l’état actif et le nom de l’exécutable décrivent le processus qui occupe ce PID à présent. Attendez la fin de l’opération puis réessayez ; ne supprimez pas le verrou et n’arrêtez aucun processus sur la seule foi de ce PID. Une tentative de modification ultérieure peut récupérer un bail périmé dès que son âge dépasse 30 secondes et que le PID enregistré n’est plus actif ; `ocx service status` se contente de l’inspecter.

### `ocx codex-shim <install|status|uninstall|remove>`

Sur macOS et Linux, `ocx codex-shim install` crée un wrapper privé dans `<OPENCODEX_HOME>/bin/codex` et le fichier à sourcer `<OPENCODEX_HOME>/codex-shell-env.sh`, dans le répertoire OpenCodex résolu. Le lanceur natif reste à l’emplacement installé par brew, npm ou fnm : mises à niveau et retours à une version précédente fonctionnent sans réécrire ce lanceur. Sur Windows, les lanceurs à base de scripts restent enveloppés sur place ; les vrais `codex.exe` restent intacts. Pour une installation Windows ne proposant que `codex.exe`, utilisez `ocx service install`.

Après la configuration PATH de brew/fnm, exécutez la commande d’activation affichée par l’installation. Avec le répertoire par défaut :

```sh
. "$HOME/.opencodex/codex-shell-env.sh"
```

Pour un répertoire personnalisé, utilisez le chemin entre guillemets affiché. Le sourçage est idempotent : il retire les doublons du répertoire privé et le place en tête de PATH. Ajoutez vous-même cette ligne après la configuration PATH dans votre fichier de démarrage pour les futures sessions ; OpenCodex ne modifie jamais ces fichiers. Un wrapper exécutable suffit pour réussir l’installation, même s’il n’est pas encore actif dans le shell courant. Une installation refusée ou un wrapper inutilisable reste un échec. `ocx status`, `ocx codex-shim status`, `ocx doctor` et `ocx connect` signalent **not active** avec la commande d’activation si PATH ne sélectionne pas le wrapper ; les avertissements de connect ne changent pas son code de sortie. Les alias, fonctions et lancements depuis le bureau ou les services nécessitent leur propre configuration.

Avant de valider une installation ou une réparation, OpenCodex exécute le lanceur enregistré avec `--version` en désactivant le démarrage du service. La modification est refusée et annulée si le lanceur résout `codex` vers le shim lui-même, renvoie un code non nul, dépasse cinq secondes, laisse des processus descendants actifs, ou ne peut pas être validé et nettoyé en toute sécurité. `codex-shim install` n’est donc pas inconditionnel. En cas de refus, réinstallez Codex afin que l’entrée PATH désigne un exécutable ou un lanceur concret, puis recommencez. Utilisez plutôt `ocx service install` lorsqu’un lanceur dynamique fourni par un gestionnaire de commandes ne peut pas satisfaire ces contrôles.

Un ancien shim Unix installé sur place n’est migré que par un `ocx codex-shim install` explicite. Le lanceur natif enregistré est restauré sans remplacer un lanceur plus récent déjà présent, puis le wrapper privé est installé. Si cette installation échoue après la restauration, le lanceur natif reste restauré et vous pouvez recommencer. Si le lanceur enregistré manque ou ne fonctionne plus, réparez l’installation avec le gestionnaire de paquets ; OpenCodex ne choisit pas une autre installation et ne réenveloppe pas le chemin du gestionnaire.

L’installation du lanceur ne prouve pas à elle seule que les requêtes Codex passeront par OpenCodex. Après une installation dont le wrapper est exécutable, la commande examine le routage Codex actuel et affiche un avertissement plutôt qu’un résultat positif lorsque le routage est externe, appartient à l’utilisateur ou ne peut pas être vérifié. Elle avertit aussi lorsque des variables de proxy sortant n’existent que dans le processus actuel alors que `config.proxy` est absent ou non résolu, car les lanceurs Codex et les services d’arrière-plan peuvent ne pas hériter de cet environnement. Ces contrôles sont en lecture seule et n’affichent jamais la valeur du proxy. Corrigez le transfert signalé et exécutez `ocx doctor` avant de compter sur le démarrage automatique.

Sur Unix, la réparation automatique ne rafraîchit que le wrapper privé ; elle ne réécrit jamais les lanceurs du gestionnaire de paquets et ne migre pas les anciens shims installés sur place. Sur Windows, après une mise à jour externe achevée qui remplace le shim, la prochaine commande `ocx` ordinaire sauvegarde le nouveau lanceur stable et rétablit le shim. Un lanceur encore en cours de modification reste intact et sera réexaminé plus tard. `ocx status`, `ocx doctor`, `ocx codex-shim status`, `ocx system codex-cli-update check` et les invocations mal formées de son espace de noms réservé ne déclenchent pas cette réparation. Un échec produit un avertissement sans faire échouer la commande demandée. Repli manuel : `ocx codex-shim install`. Définissez `codexShimAutoRestore` sur `false`, ou `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` pour désactiver ce comportement au niveau du processus.

Si un fichier de commandes Windows s’arrête après `call codex.cmd`, exécutez `ocx codex-shim install` dans une autre invite de commandes. Le programme remplace le wrapper concerné de la révision 1 et conserve le lanceur enregistré. La réparation automatique attend qu’une commande soit exécutée en dehors de ce wrapper.

| Sous-commande | Action |
| --- | --- |
| `install` | Installe le shim, ou le répare s’il est obsolète. |
| `uninstall` | Supprime les fichiers privés Unix sans modifier Codex natif ; sur Windows, restaure le lanceur d’origine. |
| `remove` | Alias de `uninstall`. |
| `status` | Indique l’état du shim et si le wrapper privé est actif dans PATH. |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

Après la désinstallation Unix, retirez la ligne de sourçage de votre fichier de démarrage et redémarrez le shell ou retirez le répertoire privé de PATH. Seuls le wrapper, le fichier d’environnement et l’état détenus par OpenCodex sont supprimés ; le lanceur du gestionnaire reste intact. Un ancien shim Unix installé sur place est libéré à l’aide de ses données de restauration enregistrées.

:::tip[Service ou shim]
Utilisez `ocx service` pour maintenir un proxy d’arrière-plan toujours actif, ce qui est recommandé. Utilisez `ocx codex-shim` pour un démarrage léger à la demande, sans démon : le proxy ne démarre que lorsque `codex` est lancé.
:::

### `ocx tray <install|start|stop|status|uninstall|remove> [--json] [--no-start]`

Installe et contrôle l’icône OpenCodex dans la zone de notification Windows. Elle démarre à l’ouverture de session et fournit des commandes du proxy accessibles en un clic. `start` et `stop` contrôlent uniquement l’icône ; utilisez son menu pour contrôler le proxy. `--no-start` s’applique à `install` et installe l’icône sans la lancer immédiatement.
Obsolète : l’application OpenCodex fournit la zone de notification sous Windows, macOS et Linux ; `ocx tray` reste disponible pour les installations sans l’application de bureau.
Lorsqu'une version plus récente du paquet est connue, la zone de notification ajoute un point bleu à l'icône en ligne, d'avertissement ou hors ligne et affiche **Update available**. Elle vérifie le badge mis en cache localement environ une fois par minute ; les résultats obsolètes ou indisponibles retirent le point. L'élément ouvre le tableau de bord, où vous pouvez lancer la mise à jour du paquet. L'installation automatique est désactivée.

## Tableau de bord

### `ocx gui`

Ouvre le [tableau de bord Web](/fr/guides/web-dashboard/) à l’adresse `http://127.0.0.1:<port>` — ou `http://127.0.0.1:<port de gestion>` lorsque l’ingress de gestion du hub est activé — et démarre automatiquement le proxy s’il n’est pas actif.

## Mise à jour

`ocx update` met à jour OpenCodex lui-même, et non la CLI Codex. Utilisez `ocx system codex-cli-update check` parmi les [commandes d’inspection système](/fr/reference/cli/agents/) pour vérifier, de façon bornée et en lecture seule, la provenance du candidat Codex CLI configuré. Cette commande n’interroge aucun registre de paquets et n’installe aucune mise à jour.

### `ocx update [--tag latest|preview]`

Lorsque OpenCodex est installé avec mise, cette commande échoue avant d'arrêter le proxy ou de modifier les fichiers du paquet et affiche `mise upgrade <outil>` avec l'alias mise local vérifié. La vérification des mises à jour reste disponible et signale une gestion externe. Des métadonnées de propriété mise illisibles ou incohérentes bloquent aussi toute modification sans deviner le nom de l'outil, et `--tag preview` ne change jamais la sélection configurée dans mise.

Sous Linux, un service en arrière-plan dont le lanceur enregistré est le lanceur de paquet de mise (`<tool>/latest/node_modules/.bin/ocx`, et non un shim mise) suit `mise upgrade` tout seul : une dizaine de secondes après la stabilisation de la nouvelle version, il draine les requêtes actives et redémarre sur celle-ci, et il se rétablit de la même façon si mise supprime plus tard la version qu'il exécutait. Sous macOS, pour un service installé via un shim mise et pour un proxy au premier plan, redémarrez-le vous-même après la mise à jour (sous macOS, d'abord `ocx service repair`).

Met à jour opencodex depuis npm. Les installations stables utilisent `@latest` ; les préversions restent sur `@preview`, sauf si vous indiquez `--tag latest|preview`. La commande détecte un dépôt de sources et vous invite alors à exécuter `git pull && bun install`. Elle ne fait rien si la version la plus récente correspondant à cette balise est déjà installée.

Les préversions sont nommées `X.Y.Z-preview.<date>` ou `X.Y.Z-preview.<date>.<attempt>`, par exemple `2.100.6-preview.20261119.1` ; la tentative numérote les publications de cette date. Sur le canal preview, les préversions sont classées par version de base, puis par date, puis par tentative, et une version sans tentative compte comme la tentative 0. Sur les deux canaux, une version stable n'est proposée à une installation en préversion que si sa version de base est supérieure à celle de la préversion, et le canal stable ne propose jamais de préversion. Ces règles régissent les vérifications de mise à jour, les notifications et l'offre de mise à jour du tableau de bord. `ocx update` installe la version désignée par l'étiquette choisie dès qu'elle diffère de la version installée ; ainsi `ocx update --tag latest` sur une installation en préversion passe à la version stable actuelle même si sa version de base n'est pas supérieure.

Avant tout arrêt, les installations npm effectuent sous Unix un contrôle borné de la propriété et de l’accès au cache. Les liens symboliques imbriqués sont examinés avec `lstat`, sans être suivis ; Windows ignore explicitement ce contrôle propre à Unix. En cas d’échec, l’opération s’interrompt tandis que l’icône et le proxy fonctionnent encore. Le proxy actif est ensuite arrêté avant le remplacement des fichiers. Un service installé est reconstruit et redémarré automatiquement ; pour une installation au premier plan, la commande indique `ocx start` comme étape suivante. Avant leur conservation, les enregistrements de mise à jour du tableau de bord masquent les chemins de profil et de cache ainsi que les valeurs UID/GID.

```bash
ocx update
ocx update --tag preview
```

Les nouvelles versions deviennent disponibles lorsque le [workflow de publication](https://github.com/lidge-jun/opencodex/actions/workflows/release.yml) les publie sur npm.

## Cycle de vie du client Remote Hub

Utilisez `ocx connect <url> --pairing-code-stdin`, `ocx connect status`, `ocx sync` et `ocx connect rotate --pairing-code-stdin`. `ocx disconnect` restaure l'état local hors ligne sans révoquer la clé du hub. Tant que le client est connecté, `ocx connect revoke --admin-token-stdin` révoque l'`apiKeyId` enregistré; après déconnexion, utilisez **Routage → Clés API** sur le hub. Les secrets passent uniquement par stdin, jamais par argv.
