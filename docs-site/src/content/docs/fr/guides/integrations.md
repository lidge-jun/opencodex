---
title: Intégrations
description: Connectez opencodex à OpenCode, Pi, OMP, Hermes, OpenClaw, Kimi Code, gjc, DeepSeek Harness, MiniMax Code, ZCode, Prime Agent, Aside, Raycast, omo, Cline CLI, Kilo, Command Code et Factory Droid depuis le tableau de bord — un commutateur par client, avec une sauvegarde avant chaque écriture.
---

L'onglet **Routage** écrit le bloc fournisseur d'opencodex dans le fichier de configuration du client,
puis peut le retirer. Dix-huit clients fonctionnent ainsi, chacun avec son propre commutateur :

Sous Windows, une surcharge exigeant un chemin absolu doit inclure une lettre de lecteur (`C:\Users\me\client`) ou un partage UNC (`\\server\share\client`). Les formes `\Users\me\client` et `/client/config`, dépendantes du lecteur courant, sont refusées. Les sélecteurs documentés comme acceptant `~` le développent depuis le répertoire personnel effectif ; Gentle Shell ne développe pas `~`.

| Client | Fichier de configuration | Format | Prise d'effet de la modification | Identifiant |
|---|---|---|---|---|
| OpenCode | `~/.config/opencode/opencode.json` | JSON | au prochain lancement direct | `OPENCODEX_OPENCODE_API_KEY` |
| Pi | `~/.pi/agent/models.json` | JSON | dans les nouvelles sessions | valeur fictive de bouclage |
| OMP | `~/.omp/agent/models.yml` | YAML | après le redémarrage d'OMP | valeur fictive `opencodex-loopback` |
| Hermes | `~/.hermes/config.yaml` | YAML | dans les nouvelles sessions | `OPENCODEX_HERMES_API_KEY` |
| OpenClaw | `~/.openclaw/openclaw.json` | JSON5 | immédiatement, sur une passerelle en cours d'exécution | `OPENCODEX_OPENCLAW_API_KEY` |
| Kimi Code | `~/.kimi-code/config.toml` | TOML | au redémarrage ou avec `/reload` | valeur fictive de bouclage |
| gjc | `~/.gjc/agent/models.yml` | YAML | dans les nouvelles sessions ou à l'ouverture de `/model` |non-secret loopback placeholder |
| DeepSeek Harness Desktop (`dsh`) | `$DSH_HOME/profiles/desktop/cordis.patch.yml` (`~/.dsh/profiles/desktop/cordis.patch.yml` par défaut) | YAML | rechargement à chaud | jeton porteur fictif et non secret pour le bouclage |
| DeepSeek Harness TUI (`dsh-tui`) | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` (`~/.dsh/profiles/dsh-tui/cordis.patch.yml` par défaut) | YAML | rechargement à chaud | jeton porteur fictif et non secret pour le bouclage |
| MiniMax Code | `~/.minimax/config.yaml` | YAML | dans les nouvelles sessions ou après l’ouverture du sélecteur de modèles | valeur fictive de bouclage |
| Prime Agent | `~/.prime/agent/models.json` | JSON | dans les nouvelles sessions | valeur fictive de bouclage |
| ZCode | `~/.zcode/v2/provider_config.json` (schemaVersion 1) ; repli historique : `~/.zcode/v2/config.json` | JSON | au redémarrage | valeur fictive de bouclage |
| Aside | `~/.aside/u/<account>/models.json` | JSON | après avoir quitté complètement puis rouvert Aside | valeur fictive de bouclage |
| Raycast | `~/.config/raycast/ai/providers.yaml` | YAML | immédiatement à l'enregistrement — Raycast surveille le fichier | aucun — bouclage uniquement |
| omo | `~/.omo/agent/models.json` | JSON | nouvelles sessions | espace réservé de bouclage |
| Cline CLI | `~/.cline/data/settings/providers.json` + `models.json` | JSON | après arrêt et redémarrage | bouclage uniquement |
| Kilo | premier fichier existant parmi `kilo.jsonc`, `kilo.json`, `opencode.jsonc`, `opencode.json` ou `config.json` sous `~/.config/kilo` (`XDG_CONFIG_HOME` déplace ce répertoire ; `kilo.jsonc` est créé si aucun n'existe) | JSONC | nouvelles sessions | `OPENCODEX_KILO_API_KEY` |
| Command Code | `~/.commandcode/providers.json` (sous Windows avec le répertoire personnel par défaut : utiliser `HOME ?? USERPROFILE` uniquement si la valeur n’est ni vide ni composée uniquement d’espaces et désigne un chemin absolu Windows, sinon `homedir()` ; un répertoire personnel fourni séparément est conservé ; ajouter `.commandcode\providers.json`) | JSON | au prochain lancement de Command Code | aucun — boucle locale sans clé (`apiKey: false`) ; l’application de bureau exige sa propre connexion et opencodex n’écrit jamais `auth.json` |
| Factory Droid | `~/.factory/settings.json` (`%USERPROFILE%\.factory\settings.json` sous Windows) | JSON | dès la détection du fichier | boucle locale sans clé |
| [Gemini CLI](/guides/integrations/#gemini-cli) | `~/.gemini/.env` + `settings.json` (`GEMINI_CLI_HOME`) | dotenv + JSON | au prochain lancement | valeur fictive de boucle locale, ou la clé déjà présente |

Les modèles GJC dotés d'une échelle d'effort de raisonnement prise en charge exportent `reasoning: true`, `thinking.levels` et `compat.supportsReasoningEffort`, afin que GJC propose le choix de l'effort. Les modèles Codex natifs reçoivent leur échelle standard même si le catalogue l'omet. Ces champs sont absents sans échelle connue ; `none` n'envoie pas d'effort et `ultra` devient `max` sur le réseau. Actualisez l'intégration pour mettre à jour ces options.

**DeepSeek Harness (DSH)**

Les intégrations nécessitent **DSH 0.1.0-rc.6** ou une version ultérieure. Choisissez `dsh` pour Desktop ou `dsh-tui` pour la TUI. Depuis la version 0.1.7, DSH recharge à chaud `[id=llm-pi-ai].config.providers.opencodex` depuis le fichier `cordis.patch.yml` de chaque profil. Vous pouvez activer et actualiser les deux profils séparément.

Si le patch manque, Desktop recherche `profiles/desktop/package.json` sous `$DSH_HOME`. La TUI vérifie ce fichier, `profiles/dsh-tui/package.json` et le patch Desktop. Si la TUI ne peut pas confirmer leur absence, **Appliquer** refuse la configuration héritée. Lancez une fois l’application concernée. Si le patch manque toujours, créez dans ce profil un fichier `cordis.patch.yml` contenant `[]`.

Si le correctif et le manifeste Desktop manquent, Desktop peut utiliser `llm-pi-ai.providers.opencodex` dans `$DSH_HOME/settings.yaml`. La TUI utilise `$DSH_HOME/settings.yaml` uniquement si aucun des deux profils n’a de correctif ni de manifeste. La désactivation peut laisser une table vide `providers: {}` dans ce fichier. Une seule intégration à la fois peut gérer le bloc commun. Si l’autre intégration cible ce bloc, elle signale un conflit (`conflict`).

Si le patch apparaît alors que l’intégration gère encore le bloc de `settings.yaml`, **Appliquer** renvoie `superseded_store`. Désactivez l’intégration propriétaire. N’activez le profil qu’après la suppression effective du bloc. En cas de `conflict` ou de `unsafe`, arrêtez-vous et vérifiez le fichier indiqué. Si DSH a déjà importé le bloc dans le profil, examinez l’entrée avant d’en prendre le contrôle.

Si vous avez supprimé le bloc à la main, le tableau de bord peut indiquer que l’intégration est désactivée alors qu’OpenCodex enregistre toujours son propriétaire. Terminez d’abord toute opération interrompue. Exécutez `ocx client off dsh` si Desktop possède le bloc ou `ocx client off dsh-tui` si la TUI le possède. Attendez la réussite de la commande avant d’activer l’autre intégration. Pour libérer un enregistrement ou terminer une opération interrompue, utilisez le chemin `DSH_HOME` d’origine, y compris les liens vers des répertoires.

Appliquer et Actualiser ne modifient que le bloc YAML géré. Appliquer et Actualiser préservent le modèle par défaut et `deepseek-official`. Restaurer remplace tout le fichier. Si le fichier a changé, Restaurer demande confirmation et sauvegarde le fichier actuel avant de le remplacer. Les modifications ultérieures peuvent être perdues. Les deux intégrations sont limitées au bouclage et n’écrivent jamais de véritables identifiants.

MiniMax Code recherche d’abord `MINIMAX_DATA_DIR`, puis `MAVIS_DATA_DIR`, avant de se rabattre sur
`~/.minimax`. Son bloc géré ne possède que `custom_provider.opencodex`. Il ne modifie ni `defaultModel`, ni
la source d’identification MiniMax sélectionnée, ni la connexion MiniMax de l’utilisateur. Après l’avoir
connecté, choisissez dans MCode une entrée `custom_provider:opencodex/<provider/model>`.
L’actualisation de l’intégration met également à jour les fenêtres de contexte par modèle et les choix
d’effort de raisonnement faisant autorité ; les capacités inconnues sont omises et l’effort courant,
qui appartient à la session MCode, est préservé.

Raycast a deux prérequis. Les fournisseurs personnalisés (Custom Providers) sont une fonctionnalité
**Raycast Pro** : avec un forfait gratuit, le fichier est tout de même écrit, mais
`ocx integration client status --client raycast` et la page **Routage** signalent un avertissement,
car Raycast ne le lira pas. Et Raycast ne crée son dossier `ai` que lorsque vous ouvrez une fois
Raycast → Settings → AI → **Reveal Providers Config** ; opencodex utilise ce dossier comme signal
d'installation et indique que le client n'est pas installé tant qu'il n'existe pas. Raycast lit
`~/.config/raycast/ai/providers.yaml` aussi bien sur macOS que sur Windows et n'honore pas
`XDG_CONFIG_HOME` ; ce chemin ne peut donc pas être déplacé.

Le bloc géré est un seul élément, `id: opencodex`, dans la séquence `providers` du fichier :
`name: OpenCodex`, `base_url: http://<host>:<port>/v1`, et chaque modèle routé avec ses `abilities` —
`tools` et `system_message` sont définis à `true` par convention d’export, `vision` suit les modalités d'entrée du
catalogue, `reasoning_effort` est défini lorsque le modèle dispose d'une échelle d'effort, et
`temperature` est désactivé pour les modèles de raisonnement. Les autres fournisseurs du fichier sont
préservés, et la désactivation ne retire que l'élément OpenCodex. Raycast prend en compte la
modification dès l'enregistrement du fichier, sans redémarrage ; les modèles apparaissent dans le
sélecteur de modèles de Raycast regroupés sous **OpenCodex**. Raycast accepte le champ facultatif
`api_keys`, mais OpenCodex l’omet volontairement et refuse les cibles hors bouclage ou exigeant
authentification : cette intégration ne fournit pas l’en-tête d’admission requis par OpenCodex.
Le signal Pro issu d’une préférence privée macOS est indicatif ; Windows ne la lit jamais et
renvoie un état inconnu. Il ne bloque pas l’écriture. Les métadonnées exportées ne prouvent pas
la prise en charge des outils pour chaque modèle. Les valeurs des autres fournisseurs sont
préservées, sans garantie pour les commentaires ou la mise en forme YAML. Le format est documenté sur
[manual.raycast.com/ai/custom-providers](https://manual.raycast.com/ai/custom-providers).

Les exports Raycast en CLI et les téléchargements utilisent la destination et la politique
d’admission du serveur actif, y compris son listener de bouclage sans authentification.
`ocx ensure` ne réactualise pas Raycast depuis sa copie de configuration enregistrée, qui peut
différer du serveur actif. Le démarrage du serveur et la synchronisation explicite restent disponibles.


Les chemins respectent les variables de remplacement propres à chaque client, lorsqu'elles existent. Pour
OMP, la présence de `OMP_PROFILE` l'emporte sur `PI_PROFILE`, même si sa valeur est explicitement vide. Un
profil nommé emploie `PI_CONFIG_DIR` comme nom de répertoire relatif au dossier personnel de l'utilisateur
et ignore `PI_CODING_AGENT_DIR` ; en l'absence de profil nommé, `PI_CODING_AGENT_DIR` l'emporte. OMP prend
en charge les en-têtes au niveau du fournisseur, mais cette première intégration est volontairement limitée
au bouclage ; la configuration distante de `x-opencodex-api-key` est reportée. Les chemins déplacés définis
par `HERMES_HOME`, `KIMI_CODE_HOME` et `XDG_CONFIG_HOME` sont eux aussi suivis au lieu d'être devinés. Le
tableau indique la valeur par défaut de chaque client.

Pour les modèles OpenAI natifs, le bloc OMP généré sélectionne leur API Responses au niveau du modèle et
préserve l'entrée d'images ainsi que les réglages de l'effort de raisonnement. Les modèles routés conservent
le dialecte Chat Completions de leur fournisseur afin que leurs adaptateurs existants restent compatibles.

OpenClaw possède plusieurs variables, aux rôles différents. `OPENCLAW_CONFIG_PATH` sélectionne le fichier ;
`OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE` et `OPENCLAW_HOME` sélectionnent le répertoire d'état, sur lequel
porte également la détection. Un profil ou un dossier personnel déplacé est donc toujours reconnu comme une
installation, tandis qu'un remplacement du chemin de configuration ne déplace que le fichier. L'ancienne
arborescence `.clawdbot` est elle aussi détectée : le répertoire moderne l'emporte lorsqu'il existe, et
l'ancien n'est utilisé que s'il est le seul présent.

Ces chemins doivent être **absolus** ou commencer par `~`. Un chemin relatif est refusé plutôt que résolu,
car il désignerait le répertoire depuis lequel chaque processus aurait été lancé. Comme ce chemin est
enregistré avec la sauvegarde, il doit désigner demain le même fichier qu'aujourd'hui.

opencodex lit ces variables dans son propre environnement. Si votre passerelle utilise un profil ou un
dossier personnel déplacé, lancez opencodex avec les mêmes variables ; sinon, il suivra correctement une
autre installation.

## Orca

Sous Windows x64, si vous lancez OpenCodex depuis npm ou les sources, ouvrez **Orca** dans la page de routage ou utilisez sa carte à côté de Codex. Terminez vos tâches et quittez complètement Orca. Réglez le proxy et cliquez sur **Ouvrir Orca**. Le réglage s’applique à la prochaine ouverture par ce bouton. Les sessions en cours continuent.

Au lancement d’Orca depuis ce bouton, OpenCodex utilise son propre moteur Bun pour créer un exécutable privé dans `<OPENCODEX_HOME>/orca-launcher/`. Prévoyez environ 350 Mo d’espace libre pour le remplacement. La version autonome compilée partage le routage de Codex.

Sélectionnez l’ordinateur local dans le menu d’utilisation. Chaque ordinateur distant affiche sa propre consommation.

- **Activé**, le proxy achemine les discussions Codex intégrées via OpenCodex. Le compte par défaut affiche l’utilisation globale de GPT pondérée par capacité sur cinq heures ou une semaine si les données sont récentes. À défaut, la valeur du compte est conservée. Il n’y a pas de réinitialisation commune. Le forfait, les crédits de réinitialisation et les restrictions restent propres au compte.
- **Désactivé**, Orca se connecte directement à ChatGPT et affiche l’utilisation du compte par défaut, même si le routage de Codex est activé.

Ce mode nécessite le tableau de bord local autonome, les installations standard par utilisateur d’Orca et de Codex via npm et le fournisseur ChatGPT par défaut. Une ouverture normale utilise le [dossier Codex](/fr/guides/codex-integration/) choisi par Orca. **Partagé avec Codex** indique que le lanceur est indisponible. Les fichiers Orca, les raccourcis et les réglages globaux restent intacts. Les hôtes distants, WSL et les fournisseurs personnalisés ne sont pas pris en charge. Les requêtes identifiées comme provenant d’Orca apparaissent dans l’utilisation et les journaux.

## Les cinq autres surfaces ne sont pas des commutateurs

**Clés API** gère les propres identifiants d'opencodex et n'est donc pas un client. **Codex CLI** est relié
par le service du proxy lui-même : démarrer opencodex applique ce routage et l'arrêter restaure le routage
natif ; aucun fichier ne doit donc être activé ou désactivé séparément. **Claude** conserve son propre
indicateur d'activation et le flux **Enregistrer/Appliquer** de Desktop, tandis que **Grok Build** conserve
sa barrière « sélectionner, puis appliquer » pour les modèles. Ces règles sont antérieures à cette
fonctionnalité et restent inchangées. **Cursor** n'écrit absolument rien : son onglet affiche la détection,
les valeurs de la passerelle et la dernière requête observée, et tout le reste se passe dans Cursor Private
Inference.

## Restauration

Avant chaque écriture réussie, un instantané de votre fichier est créé ; votre état antérieur reste donc
toujours récupérable :

- **Annuler** apparaît sur l'opération la plus récente lorsque votre fichier correspond toujours à ce qui a été écrit.
- **Restaurer ce point…** apparaît sur les opérations plus anciennes, ou lorsque le fichier a changé depuis l'opération. Une restauration malgré une telle modification demande une deuxième confirmation avant de remplacer vos changements récents et les sauvegarde elle aussi, afin que la restauration puisse être annulée.
- Dix sauvegardes sont conservées par client. Au-delà, les fichiers d'instantanés les plus anciens sont supprimés et leurs lignes d'historique affichent **Sauvegarde expirée**.

La désactivation ne supprime que les entrées enregistrées par opencodex comme lui appartenant. Si votre
fichier a changé après l'écriture, le comportement dépend de l'intégrité de ces entrées et du format du
fichier. Pour les configurations JSON strictes (comme Pi), une modification **à côté** du bloc géré —
par exemple l'ajout d'un serveur MCP ou de votre propre fournisseur — affiche **Mise à jour nécessaire** :
l'actualisation fusionne les changements autour de vos entrées et les conserve, même si le formatage peut
être normalisé. Font exception les valeurs que JSON ne peut pas réécrire exactement : un nombre non fini
comme `1e999`, un nombre qu'une réécriture arrondirait (un très grand entier ou une valeur si petite qu'elle
deviendrait zéro), `-0`, une même clé écrite deux fois dans un objet ou une imbrication de plus de 1000
niveaux. Dans ces cas, le commutateur est verrouillé afin que rien ne soit modifié ou supprimé silencieusement.
**OpenCode, OpenClaw, OMP, DSH, Hermes, Kimi Code et Gemini CLI** ne sont pas affectés non plus par les modifications voisines, mais pour une autre raison : leurs outils
d'écriture ne modifient, octet par octet, que leurs propres plages gérées ; le reste du fichier
n'est jamais réécrit. Pour les autres formats susceptibles de contenir des commentaires (gjc,
MiniMax Code et Raycast — documents YAML réécrits en entier), ou lorsque les propres entrées
d'opencodex ont été modifiées, le commutateur se verrouille et la désactivation est refusée plutôt que de
deviner quelles modifications vous appartiennent.

Gemini CLI fait exception. Même si vous modifiez l'un des trois réglages pendant la connexion, vous pouvez désactiver le commutateur : votre réglage est conservé et seules les autres entrées d'opencodex sont retirées. Lancez-le avec `gemini -m <provider>/<model>`. Dans un projet qui a son propre `.env`, ou dans un dossier auquel Gemini CLI ne fait pas confiance, cette connexion n'est pas utilisée. La configuration et les limites sont décrites dans la [section Gemini CLI en anglais](/guides/integrations/#gemini-cli).

Exception pour Hermes : l'ajout de `session_affinity_header: session-id` seul dans un bloc déjà géré peut être adopté via **Apply** ; toute autre modification d'un champ géré reste un conflit. Jusqu'à cette application, l'actualisation automatique de la liste des modèles est également suspendue. Le réglage concerne tous les modèles du provider et nécessite une version de Hermes qui le prend en charge ; il ne garantit aucun taux de succès du cache. Voir le [guide de mise à niveau en anglais](/guides/integrations/#hermes-session-affinity).

<a id="interrupted-changes"></a>

## Modifications interrompues

Si opencodex est arrêté de force ou si la machine perd l'alimentation pendant la modification de la configuration d'un client, une trace de cette modification reste dans le dossier `integrations` du répertoire de configuration d'opencodex. Le prochain `ocx start`, la prochaine modification de ce client ou `ocx uninstall` s'en sert pour terminer ou annuler la modification. Vos propres modifications faites entre-temps dans le fichier sont conservées.

`ocx uninstall` s'arrête avant de supprimer le répertoire de configuration d'opencodex lorsqu'une telle modification ne peut pas être réglée, car cette trace peut être la seule preuve qu'un bloc du fichier du client vient d'opencodex. Le service et le proxy peuvent déjà être arrêtés et supprimés à ce stade. Le message indique le client, la raison et, si nécessaire, le fichier de trace.

| Raison dans le message | Que faire |
| --- | --- |
| Le répertoire du client est absent (**is missing**) | Reconnectez le disque ou restaurez le répertoire, puis relancez `ocx uninstall`. Si le client a définitivement disparu, supprimez le fichier de trace indiqué dans le message et relancez la commande. Si le répertoire réapparaît ensuite, vous devrez en retirer vous-même le bloc opencodex. |
| Une version plus récente l'a écrite (**a newer opencodex version wrote it**) | Installez cette version ou une version ultérieure et lancez `ocx uninstall` avec elle. Ne supprimez pas le fichier de trace : une version plus ancienne ne peut pas savoir ce que la modification a fait. |
| La configuration actuelle ne désigne pas ce fichier (**is not a file this configuration names**) | Définissez de nouveau la variable utilisée pour la modification, par exemple `CLINE_DIR` ou `OPENCODE_CONFIG`, ou rendez le répertoire accessible en écriture. Relancez ensuite `ocx uninstall`. |
| `integration_mutation_busy` | Un autre processus modifie le client. Attendez qu'il ait terminé, puis relancez `ocx uninstall`. |

Un fichier de trace contient des copies de la configuration du client et peut contenir des identifiants : ne le partagez pas. Un fichier de trace endommagé est conservé à côté des autres avec `.corrupt` à la fin de son nom et ne bloque rien. Cline fait exception, car sa modification porte sur deux fichiers : une trace endommagée, ou une modification de l'un des fichiers après l'interruption, arrête la désinstallation. Fermez Cline et suivez le message.

## Prévisualiser et confirmer les modifications

Appliquer, Remplacer, Désactiver et Restaurer commencent désormais par un aperçu. La boîte de dialogue
indique exactement quels réglages gérés vont changer, avec les chemins concernés dans les limites prévues
et la nature de chaque modification : ajout, mise à jour ou suppression. Examinez ce plan avant de confirmer.

Lorsqu’un plan n’indique aucune modification, cela signifie que le document client géré est déjà dans l’état
demandé. Pour un profil Aside sélectionné, la confirmation peut tout de même enregistrer sa préférence de
synchronisation, même si le document géré ne change pas.

Si le fichier change après votre examen, l'écriture est refusée car le plan est devenu obsolète. La boîte de
dialogue remplace l'ancien plan par le nouveau et vous demande de confirmer à nouveau ; elle ne relance jamais
l'écriture automatiquement. Si l'aperçu indique qu'aucun catalogue de modèles n'est encore chargé, la boîte de
dialogue reste ouverte et propose **Charger le catalogue et réessayer** : elle relit la liste des intégrations,
puis redemande le plan.

Aside utilise le même flux d'aperçu et de confirmation pour un seul profil sélectionné à la fois. **Synchroniser
tous les profils** reste une action groupée distincte et n'est pas liée à un aperçu combiné unique. Un plan décrit le fichier d'un seul profil : la carte
de la Vue d'ensemble d'une intégration Aside en conflit propose donc **Choisir un profil**, et le bloc se
remplace depuis la page de ce profil.

## À quoi s'attendre, en toute transparence

**Le formatage n'est généralement pas préservé.** L'application analyse une configuration avant de la
réécrire ; JSON peut donc être reformaté.
OpenCode, OpenClaw, OMP, DSH, Hermes, Kimi Code et Gemini CLI font exception. Pour OpenCode, OpenClaw et Gemini CLI, seules les entrées gérées par opencodex changent ; les commentaires et l'ordre des clés sont conservés. Les outils d’écriture YAML d’OMP, de Hermes et de DSH ne modifient que le fragment géré. Pour OMP et Hermes, il s’agit de `providers.opencodex` ; pour DSH, de `[id=llm-pi-ai].config.providers.opencodex` dans le patch du profil choisi ou de `llm-pi-ai.providers.opencodex` dans l’ancien fichier `settings.yaml`. Ils préservent octet par octet les commentaires et le formatage des fournisseurs sans rapport. Si la plage source exacte ne peut pas être identifiée de manière
sûre, l'opération est refusée. L'outil d'écriture de Kimi Code ne remplace que ses propres tables `[providers.opencodex]` et `[models."opencodex/…"]` dans `config.toml`, conserve les commentaires et les tables `[[hooks]]`, et refuse si ces tables sont écrites autrement. Pour les autres clients, utilisez **Restaurer** lorsque vous avez besoin des
octets précédents du fichier : l'instantané en est une copie exacte, sauf pour GitHub Copilot Desktop App : son Annuler ne restaure que les lignes gérées du fournisseur et des modèles. Pour pouvoir récupérer toute la base de données, faites une sauvegarde SQLite séparée.

**Si une valeur ne peut pas être réécrite fidèlement, le commutateur refuse l'opération.** L'aller-retour
couvre les types de valeurs que ces formats emploient en pratique. Lorsqu'il ne le peut pas — par exemple
pour un fichier TOML utilisant `inf` ou `nan`, que l'analyseur disponible ne peut relire avec exactitude —
l'application s'arrête et le signale au lieu d'écrire une valeur modifiée en prétendant que l'opération a
réussi. Le fichier concerné est indiqué et rien n'est déplacé sur le disque. Vous pouvez toujours modifier
ce fichier manuellement ; seule la réécriture automatique est refusée.

Les dates et heures TOML empêchent également la réécriture automatique : la fusion
les convertirait en chaînes entre guillemets, y compris dans les tableaux et les
tables en ligne. Les dates déjà écrites entre guillemets restent prises en charge.
Pour conserver une date typée sans guillemets, modifiez manuellement la configuration.

**Pi, Kimi Code, gjc, MiniMax Code et l'intégration DSH gérée fonctionnent uniquement avec une adresse de
bouclage.** Les quatre premiers n'ont aucun champ de configuration pour l'en-tête `x-opencodex-api-key`
qu'exige une liaison hors bouclage. DSH possède une table d'en-têtes générique, mais rc.6 ne documente pas
cet en-tête d'admission dédié comme contrat d'intégration pris en charge ; l'outil d'écriture géré échoue
donc de façon fermée plutôt que d'improviser. Donnez-leur accès au bouclage par un tunnel SSH ou par un
relais local qui ajoute l'en-tête.

**L'intégration OMP générée est elle aussi volontairement limitée au bouclage.** OMP prend en charge les
en-têtes au niveau du fournisseur, mais cette première intégration n'écrit pas les identifiants distants
`x-opencodex-api-key`. Pour l'instant, la configuration manuelle d'OMP à distance sort du périmètre de
l'intégration gérée.

**Kimi Code ne peut pas contenir de référence à une variable d'environnement** ; sa configuration reçoit
donc la valeur fictive `opencodex-loopback` plutôt qu'une clé. Aucun véritable identifiant n'est écrit dans
une configuration cliente.

**Pour `ocx opencode`, le bloc fournisseur du lanceur l'emporte.** Le lanceur injecte
`provider.opencodex` par `OPENCODE_CONFIG_CONTENT`, qui est prioritaire sur la même entrée enregistrée sur
le disque ; le reste de votre configuration opencode continue de s'appliquer normalement. Ces blocs sont
construits à partir des mêmes métadonnées canoniques effectives que les exports : capacités, choix de
raisonnement et limites connues sont repris tels quels, la limite de sortie recourant au besoin au
repli `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))` exigé par le schéma, borné au contexte. Le commutateur
décrit ici est celui qui compte lorsque vous lancez directement `opencode`.

## Depuis le terminal

Les mêmes opérations sont disponibles sans interface graphique :

```bash
ocx integration client status
ocx integration client enable --client hermes
ocx integration client disable --client hermes
ocx integration client history --client hermes
ocx integration client restore --op <opId> [--confirm-drift]
```

`--overwrite-conflict` est la forme terminale de **Replace** :

```bash
ocx integration client enable --client zcode --overwrite-conflict
```

Comme `--confirm-drift`, il n'est jamais supposé : sans lui, un conflit reste refusé.
Il ne s'applique qu'à `enable` ; forcer un *disable* sur un conflit supprimerait un bloc
que nous n'avons jamais écrit, donc cette combinaison est rejetée.

Pour MiniMax Code, connectez une fois le fournisseur puis utilisez l’enveloppe qui vérifie la connexion :

```bash
ocx integration client enable --client mcode
ocx mcode
```

Une fois l’intégration connectée, `ocx sync` et `POST /api/sync` actualisent les catalogues MCode,
Pi, Aside, Raycast, omo, OpenCode et Kilo gérés. Le démarrage du proxy actualise aussi le
catalogue Raycast géré. Les changements de visibilité, de fournisseur ou de préréglage actualisent
Pi, Aside, Raycast, omo, OpenCode et Kilo. Les blocs absents, modifiés par un tiers, non sûrs ou
supprimés manuellement restent intacts ; réactivez explicitement l’intégration lorsque vous
souhaitez la reconnecter. Démarrez une nouvelle session Pi, OpenCode ou Kilo pour charger le
fichier actualisé.

Le CLI distinct de la plateforme MiniMax (`mmx`) n’est pas une intégration à commutateur de fichier. Ses
commandes textuelles utilisent le point de terminaison compatible avec Anthropic de MiniMax ; OpenCodex
fournit donc un lanceur isolant les identifiants et limité à l’adresse locale :

```bash
ocx mmx text chat --model anthropic/claude-opus-5 --message "Hello"
ocx mmx text repl --model openai/gpt-5.6-sol
```

Seules les commandes `mmx text chat` et `mmx text repl` passent par le proxy. Utilisez directement `mmx`
pour les commandes MiniMax natives d’image, de vidéo, de parole, de musique, de vision, de recherche, de
quota, d’authentification, de configuration, de fichier et de mise à jour. L’enveloppe emploie une
configuration temporaire qui ne contient qu’une valeur fictive locale et non secrète ; elle ne charge
jamais les identifiants OAuth ou de clé d’API de `~/.mmx`, et refuse les remplacements `--api-key`,
`--base-url` et `--region`. Consultez [Clients MiniMax](/fr/guides/minimax/) pour connaître le flux complet
et ses limites.

`--confirm-drift` n'est jamais présumé. Si le fichier a changé depuis l'opération que vous restaurez, la
commande refuse et vous l'indique : remplacer vos modifications plus récentes relève de votre décision.

Les détails des clients ont été vérifiés par rapport au format de configuration propre à chaque projet ;
consultez les notes de recherche dans
`devlog/_fin/260802_client_toggle_api/002_client_toggle_matrix.md` pour savoir ce qui a été contrôlé et quand.

## ZCode 3.14 et versions ultérieures

Ces chemins sont les valeurs par défaut. Un `dataBaseDir` absolu dans `~/.zcode/v2/setting.json`, toujours dans le dossier personnel par défaut, déplace le stockage vers `<dataBaseDir>/.zcode/v2/provider_config.json`. `ZCODE_DATA_DIR` désigne directement la racine `.zcode` et prime sur ce réglage ; `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` prime pour le fichier des fournisseurs. Un réglage illisible, mal formé ou relatif bloque les nouvelles applications et actualisations. Les droits de propriété et les données de restauration existants sont conservés. Voir les [règles de chemin et de restauration en anglais](https://opencodex.me/guides/integrations/#zcode-314-and-later).

ZCode 3.14 a déplacé ses fournisseurs personnalisés vers `~/.zcode/v2/provider_config.json` et ne
lit plus `~/.zcode/v2/config.json` qu'au travers d'un import unique, exécuté seulement quand le
nouveau fichier est absent. ZCode crée ce nouveau fichier au premier lancement : sur toute
installation déjà démarrée une fois, l'import a donc déjà eu lieu et une écriture dans
`config.json` n'atteint plus rien.

opencodex écrit désormais `provider_config.json` directement quand il le peut. Activer
l'intégration ajoute la règle de fournisseur `opencodex` dans ce fichier, une actualisation du
catalogue la met à jour, et la désactivation retire exactement ce qu'opencodex y a mis. Toutes les
autres règles du fichier restent intactes, y compris celle qu'un autre fournisseur conserve pour un
identifiant de modèle qui figure aussi chez nous. Une règle portant l'identifiant `opencodex`
qu'opencodex n'a pas écrite est un conflit et non quelque chose à reprendre : réglez-la dans ZCode,
ou utilisez l'écrasement explicite.

Deux situations refusent encore au lieu d'écrire. Un bloc écrit par opencodex avant le déplacement
du stockage maintient l'intégration sur `config.json` : désactivez-la d'abord à cet endroit, puis
réactivez-la pour écrire le nouveau stockage. Et un `provider_config.json` dont le
`schemaVersion` n'est pas un de ceux qu'opencodex a observés est signalé plutôt que fusionné :
ce fichier contient tous les fournisseurs de ZCode, et y affirmer une forme échangerait une
absence d'effet silencieuse contre une perte silencieuse. L'état nomme le fichier que ZCode lit dès
que l'intégration ne l'écrit pas.

Dans ce second cas, ajoutez le fournisseur dans les réglages de ZCode : URL de base
`http://127.0.0.1:10100/v1` (ajustez le port à votre écoute), une clé non vide quelconque, et les
identifiants de modèle donnés par `ocx export --client zcode`. Supprimer
`provider_config.json` pour relancer l'import de ZCode n'est pas pris en charge : cela détruit
tous les fournisseurs que ZCode y conserve.

## Cline CLI

Cline CLI utilise providers.json et models.json. Quittez Cline avant toute modification ou synchronisation, puis redémarrez-le. Annuler restaure les deux originaux. Le fournisseur par défaut reste inchangé. Cette intégration ne migre pas le stockage des anciennes extensions VS Code.

```bash
ocx integration client enable --client cline
ocx integration client history --client cline
ocx integration client restore --op <operation-id>
```

[CLI / rollback / CLINE_PROVIDER_SETTINGS_PATH](/guides/integrations/#cline-cli).

## Effort de raisonnement des rôles omo (Codex / LazyCodex)

Lorsque LazyCodex est détecté, la section **omo (Codex / LazyCodex)** de l’onglet omo permet de choisir le modèle et l’effort de raisonnement de chaque rôle de `$CODEX_HOME/agents/*.toml`, puis de cliquer sur **Enregistrer**. Une ligne dont le rôle n’a pas de modèle fixé peut enregistrer un effort seul ; le rôle continue alors d’hériter de son modèle. opencodex ne modifie que les clés racine `model` et `model_reasoning_effort` du fichier du rôle et insère les valeurs manquantes près du début du fichier ; les instructions du rôle, les autres commentaires et les autres clés restent inchangés. Un enregistrement qui ne change que le modèle n’envoie pas `effort` et conserve les deux valeurs d’effort. Choisir un niveau insère ou remplace `model_reasoning_effort` dans le fichier du rôle et l’écrit aussi dans `[codex].agents.<role>.reasoning` de `~/.omo/omo.jsonc` lorsque LazyCodex prend en charge ce niveau (`ultra` reste uniquement dans le fichier du rôle et un ancien `reasoning` est supprimé). En ligne de commande, `ocx agent roles set <role> <model> --effort <level>` fait la même chose.

Chaque ligne propose **Hériter de l’effort**, y compris pour les rôles dont l’effort est déjà fixé. Remplacer un effort fixé par cette option puis enregistrer envoie `"effort": null` : la ligne racine `model_reasoning_effort` du fichier du rôle et son commentaire de fin de ligne sont supprimés, ainsi que `[codex].agents.<role>.reasoning` dans omo.jsonc. Le modèle reste fixé. Codex détermine ensuite l’effort comme pour tout rôle sans valeur propre (une valeur explicite au lancement, la valeur par défaut de `[agents]` ou la session parente), et non à partir d’une valeur par défaut fixe du modèle. Seule une valeur existante, sous forme de chaîne sur une seule ligne, peut être supprimée ; une valeur multiligne ou qui n’est pas une chaîne est refusée avec 409 `unsupported_model_value`, sans modifier aucun des deux fichiers.

Sur `PUT /api/codex-agent-roles/{role}`, omettre `model` laisse tels quels le modèle fixé dans le fichier du rôle et le `model` de omo.jsonc : un rôle sans modèle fixé continue d’hériter de son modèle pendant que son effort change ou est effacé. Le tableau de bord envoie cette requête limitée à l’effort pour une telle ligne, et, lorsqu’un niveau pris en charge par LazyCodex est enregistré, un rôle sans entrée dans omo.jsonc en reçoit une qui contient seulement `reasoning`. Un `model` à `null` est refusé avec 400 `invalid_model`, car un enregistrement ne supprime jamais un modèle fixé, et une requête sans `model` ni `effort` est refusée avec 400 `empty_update` avant toute lecture du fichier du rôle ou de omo.jsonc. `ocx agent roles set` exige toujours un modèle.

Si `~/.omo/omo.jsonc` n’existe pas, il n’est pas créé. L’enregistrement ne modifie que ces valeurs dans le texte du fichier ; les commentaires, l’ordre des clés et la mise en forme sont conservés. S’il n’est pas valide, répète la clé à modifier ou contient un commentaire entre le nom et la valeur d’une clé à supprimer, il reste intact et un message le signale ; modifiez alors l’entrée à la main. Un miroir ignoré n’annule pas l’enregistrement du fichier du rôle. Si le fichier du rôle est enregistré mais que l’écriture de omo.jsonc échoue, le bouton de la ligne devient **Réessayer omo.jsonc** et renvoie le même choix d’effort, y compris un effacement par **Hériter de l’effort** (`null`). Tant que ce nouvel essai n’a pas réussi, un clic ultérieur sur **Enregistrer** ou sur **Appliquer** dans **Attribution auto**, sans modification de l’effort de ce rôle, renvoie aussi ce choix en attente ; un effort choisi explicitement le remplace.

**Attribution auto** propose un effort pour chaque rôle évalué dont le modèle choisi possède une liste d’efforts non vide, et **Appliquer**, **Tout appliquer** ou `ocx agent roles suggest --apply` insère ou remplace sa valeur `model_reasoning_effort`. L’effort est placé sur les niveaux propres au modèle choisi : le plus bas, celui par défaut, celui juste au-dessus du niveau par défaut, ou le plus haut. Une liste vide ne donne aucune proposition d’effort (`proposedEffort: null`) ; **Appliquer** omet alors `effort` et laisse tel quel l’effort déjà fixé. Une proposition `null` n’efface jamais un effort fixé.

## Kilo

Kilo n’écrit que `provider.opencodex` dans le premier fichier global existant sous `~/.config/kilo` (`XDG_CONFIG_HOME` déplace ce répertoire ; `kilo.jsonc` est créé si aucun candidat n’existe). Si un autre fichier candidat définit aussi `provider.opencodex`, l’état signale un conflit et Appliquer refuse. Les autres clés restent inchangées. Les choix de raisonnement par modèle sont écrits sous forme de carte de variantes dans le bloc fournisseur, à partir des mêmes métadonnées canoniques effectives que l’export OpenCode. `ocx sync` et `POST /api/sync` actualisent un bloc Kilo possédé par OpenCodex ; démarrez une nouvelle session Kilo pour charger le fichier actualisé. Appliquer réécrit tout le fichier ; commentaires et virgules finales ne sont pas conservés. Sélectionnez `opencodex/<modèle>` dans Kilo.

Désactiver peut retirer le bloc appartenant à OpenCodex du fichier enregistré même si un autre candidat est en conflit ou ne peut pas être analysé ; cet autre fichier reste intact.

```bash
ocx integration client enable --client kilo
```

## Factory Droid

Factory Droid utilise `~/.factory/settings.json` (`%USERPROFILE%\.factory\settings.json` sous Windows). Activez explicitement l’intégration avec `ocx integration client enable --client droid`, puis choisissez un modèle personnalisé dans `/model`. Les entrées gérées n’utilisent pas de clé et fonctionnent uniquement en boucle locale. La désactivation supprime ces entrées ; l’annulation restaure les octets sauvegardés. Si l’ancien `config.json` contient des entrées OpenCodex ou si `settings.local.json` remplace `customModels`, résolvez ce conflit avant l’activation. Consultez la [documentation Factory BYOK](https://docs.factory.ai/model-independence/byok).

## Hermes / Command Code: model names

Hermes and Command Code support `--model-names alias|routed` (API: `modelNames`).
The default is `routed`, independent of `preferModelAliasIds`. A connection
stores its mode; later Apply without the option preserves it. Alias mode uses
only provider-qualified aliases that the router proves equivalent; missing,
unsafe or colliding aliases fall back to routed keys. Combos keep their keys.
Removed/renamed aliases migrate on the next successful managed refresh, with
foreign-edit refusal. Named Hermes profiles need explicit Apply.

`ocx export --client hermes --model-names alias --json` previews a current
already loaded catalog without writing client files or managed state; a cold or
stale catalog returns unavailable. Explicit `--out` writes an export artifact.
See the [English integration guide](/guides/integrations/#opt-in-alias-model-names)
for the canonical workflow.
