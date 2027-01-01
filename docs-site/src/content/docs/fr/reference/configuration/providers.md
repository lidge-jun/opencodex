---
title: Configuration du fournisseur
description: Entrées du fournisseur, authentification, points de terminaison, catalogues de modèles, quotas, limites de contexte et options spécifiques au fournisseur.
---

Un fournisseur indique à opencodex où se trouve un modèle, quel adaptateur de protocole il utilise et comment les requêtes sont
authentifiées.

## Nombre d’images par requête Mistral

La limite d’images de Mistral et le réglage `mistralMaxImages` sont décrits dans la [référence canonique en anglais](/reference/configuration/providers/#mistral-images-per-request). Pour les éléments `image_url` qui atteignent le limiteur, les références absentes, vides ou non textuelles sont remplacées par du texte dans la copie sortante sans consommer la limite. Lors de la traduction des requêtes Responses, le parseur omet les blocs `input_image` sans URL utilisable ni identifiant de fichier. Dans un bloc de message ou de sortie d’outil, un `file_id` non vide sans `image_url` non vide entraîne le refus de la requête par la protection des médias avant l’envoi à Mistral ; dans un `agent_message` rejoué, que la protection n’inspecte pas, le parseur émet à la place un marqueur textuel `[image: <file id>]` envoyé comme texte ordinaire sans consommer la limite d’images. Le limiteur compte seulement les chaînes non vides dans `image_url` ou `image_url.url`, sans vérifier la syntaxe ni l’accessibilité des URL. Les autres destinations Chat conservent toutes les images, sauf si un modèle déclare `maxImagesPerRequest`.

## Contexte des fournisseurs personnalisés

En l’absence de fenêtre déclarée ou configurée, OpenCodex utilise les métadonnées Azure, puis celles du modèle dans les tables embarquées du fabricant ou des agrégateurs, puis le Context cap activé, et enfin 128k. Le minimum des valeurs déclarées/configurées est conservé et le cap reste une limite. Les fournisseurs intégrés ne changent pas. L’ID exact est prioritaire ; les variantes de casse ou point/tiret doivent être non ambiguës. L’estimation affecte la compaction de Codex et les catalogues clients, dont Claude, mais ne prouve pas la capacité du relais pour le routage. Configurez modelContextWindows ou Context cap si le relais accepte moins. Aucun cap n’est activé automatiquement et aucune requête de test n’est envoyée au modèle. Les limites de l’API OpenAI ne sont pas celles de l’abonnement Codex.

Cette estimation est désactivée par défaut : activez-la par fournisseur avec `inferContextWindow: true`. Sans ce réglage, une fenêtre absente utilise le Context cap activé, puis 128k.

## GPT-6.1 Terra

[GPT-6.1 Terra](https://openai.com/index/introducing-gpt-6-1-terra/), sorti le 26 octobre 2026, succède à GPT-5.6 Terra. `gpt-6.1-terra` reste disponible aux côtés de `gpt-5.6-terra`, sans changement de modèle par défaut ni de liste de sous-agents. GitHub Copilot utilise Responses ; OpenRouter propose `openai/gpt-6.1-terra` avec un contexte de 1,050,000 tokens et des tarifs de $1.00 en entrée / $5.00 en sortie par million de tokens.

Codex natif : contexte par défaut de 500,000 tokens, plafond étendu de 872,000, effort par défaut `low` et niveaux `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Le niveau natif `ultra` est envoyé sous la forme `max` sur le réseau. La ligne native propose uniquement Fast.

[API OpenAI](https://developers.openai.com/api/docs/models/gpt-6.1-terra) : contexte de 1,050,000 tokens, sortie maximale de 128,000 ; entrée texte/image, sortie texte ; connaissances arrêtées au 2026-06-01. Efforts : `none`, `low`, `medium` (par défaut), `high`, `xhigh`, `max`. Points de terminaison : `v1/responses` et `v1/chat/completions` ; les appels d’outils nécessitent Responses.

Par million de tokens : $1.00 en entrée, $0.05 en lecture du cache, $1.25 en écriture du cache (30 minutes), $5.00 en sortie. Au-delà de 272,000 tokens d’entrée, toute la requête est facturée à 2× pour l’entrée et le cache, et 1.5× pour la sortie : respectivement $2.00 / $0.10 / $2.50 / $7.50. Le mode Fast coûte 2×.

## Sélection des modèles à l’inscription

Une nouvelle connexion sans OAuth attend une liste de modèles fiable avant de les exposer. Si l’onglet Models contient au moins 20 lignes distinctes, tous les interrupteurs de modèles sont initialement OFF ; le fournisseur reste ACTIVE. Les connexions utilisant effectivement OAuth ou la connexion ChatGPT conservent leurs valeurs par défaut.

Cette règle ne s’applique qu’à l’inscription d’un nouveau fournisseur. Les mises à jour, reconnexions et remplacements de clé préservent les choix existants. Après l’initialisation, activez les modèles souhaités dans Models ou avec les commandes ci-dessous. La politique distincte concernant les nouveaux modèles reste inchangée. Remplacez `<model-id>` par un ID de la liste.

```sh
ocx models live --provider openrouter
ocx models enable '<model-id>'
ocx models disable '<model-id>'
ocx models provider openrouter on
```

Après une inscription ou une connexion OAuth dans l’interface, une boîte de dialogue permet d’ouvrir Models. La CLI affiche les commandes de gestion des modèles, aussi présentes dans les étapes suivantes du JSON. `--no-wait` indique une connexion en attente, pas terminée. Lancez le proxy avec `ocx start` avant les commandes de modèles en direct.

## Champs de premier niveau liés aux fournisseurs

| Champ | Type | Par défaut | Signification |
| --- | --- | --- | --- |
| `providers` | `Record<string, OcxProviderConfig>` | — | Mappage du nom du fournisseur avec la configuration du fournisseur. |
| `openaiProviderTierVersion?` | `2` | défini par la migration | Marque la projection OpenAI prenant en compte les options uniques comme terminée. |
| `disabledModels?` | `string[]` | — | Modèles masqués du catalogue de Codex et de `/v1/models`, mais non bloqués des appels proxy directs. Un identifiant acheminé est supprimé des listes. Un identifiant natif qualifié de compte masque uniquement cette ligne de sélecteur ; un identifiant GPT natif nu masque la ligne nue et chaque ligne de sélecteur de compte pour ce modèle. La page Modèles du tableau de bord expose uniquement les lignes natives routées et nues ; utilisez ce champ de configuration directement pour masquer une ligne qualifiée par le sélecteur. |
| `omitDisabledNativeModels?` | `boolean` | `false` | Par défaut : `false`. Avec `"omitDisabledNativeModels": true` dans `config.json`, puis `ocx sync`, les lignes natives désactivées sont omises du catalogue, du cache et de la découverte HTTP au format Codex. Le modèle d’héritage natif validé avant omission conserve les métadonnées des lignes routées. Les requêtes directes gardent leur routage habituel. |
| `providerContextCaps?` | `Record<string, number>` | `{}` | Limites de contexte actives par fournisseur. Les fenêtres ordinaires sont réduites ; les modèles natifs prenant en charge une fenêtre longue peuvent être étendus uniquement jusqu’à leur propre plafond pris en charge. |
| `providerContextCapValues?` | `Record<string, number>` | `{}` | Dernières limites sélectionnées par fournisseur, conservées après désactivation. Ces valeurs n’activent aucun plafond. Une valeur active est prioritaire sur une valeur mémorisée. |
| `contextCapValue?` | `number` | `350000` | Valeur par défaut lors de la première activation. Les activations suivantes restaurent la sélection du fournisseur. Modifier la valeur globale avec `setAll: true` ne modifie que les plafonds actifs ; `setAll: true` sans valeur active tous les fournisseurs configurés à la valeur globale actuelle. |
| `codexAccounts?` | `CodexAccount[]` | `[]` | Métadonnées du compte pool ChatGPT/Codex gérées par Codex Auth. Les secrets vivent séparément dans `codex-accounts.json`. |
| `pausedCodexAccountIds?` | `string[]` | `[]` | Comptes exclus de la sélection du pool jusqu'à la reprise, y compris le compte principal `__main__` lorsqu'il est mis en pause. La pause et la reprise manuelles mettent aussi à jour les entrées principales et du pool existantes du même compte et espace de travail. |
| `codexAccountNamespaces?` | `Record<string, string>` | — | Mappage facultatif d’un sélecteur de modèle public arbitraire vers une cible de compte Codex stockée. Lorsque les lignes du sélecteur qualifié par compte sont activées, chaque sélecteur dont la cible est présente ajoute des lignes `<selector>/<native-openai-model>` distinctes au sélecteur Codex ; chaque ligne utilise uniquement ce compte. Dès qu'un sélecteur est actif, les lignes natives non qualifiées sont masquées dans le sélecteur, mais leurs identifiants restent routables et figurent toujours dans la réponse brute de `/v1/models`, sauf désactivation explicite. |
| `codexAccountPickerEnabled?` | `boolean` | désactivé lorsque la carte est vide | Contrôle si les mappages `codexAccountNamespaces` éligibles génèrent des lignes de sélecteur Codex qualifiées pour le compte. `true` permet aux lignes mappées d'apparaître. Si elle est omise avec une carte non vide, elle est traitée comme activée pour des raisons de compatibilité ascendante ; si la carte est vide, elle est éteinte. `false` masque les lignes générées et restaure les lignes nues du sélecteur natif sans supprimer les mappages ni désactiver le routage exact `<selector>/<native-openai-model>`. |
| `activeCodexAccountId?` | `string` | — | Compte de pool sélectionné manuellement pour la prochaine demande. La sélection efface l'affinité des threads ; les demandes en cours conservent les informations d’identification capturées. |
| `codexAccountPriorities?` | `Record<string, number>` | — | Ordre de sélection par compte pour le pool Codex : identifiant de compte → entier de `-100` à `100`, **les valeurs élevées sont prioritaires**, une valeur absente équivaut à `0`. Cette limite porte sur le classement, et non sur l'admissibilité : la sélection retient, parmi les comptes déjà admissibles, le niveau prioritaire le plus élevé qui dispose encore d'une marge de quota, puis `accountPoolStrategy` choisit un compte dans ce niveau. Un niveau est ignoré uniquement lorsque chacun de ses membres atteint son propre seuil effectif non nul (valeur spécifique au compte ou seuil global), est en temporisation, est temporairement évité, est suspendu ou doit être réauthentifié ; un quota inconnu ne suffit jamais à considérer un niveau comme épuisé. L'ordre ne rend jamais admissible un compte qui ne l'est pas et ne réaffecte jamais une tâche déjà liée à un compte. Le compte principal `__main__` participe selon les mêmes règles ; la connexion Codex Desktop peut ainsi être configurée pour être utilisée en dernier. Sans entrée, le pool se comporte exactement comme auparavant. Un mappage mal formé est ignoré avec un avertissement dans la console : l'ordre est désactivé et la configuration n'est pas réparée. Ce champ est géré par `ocx account priority` et la page Codex Auth. |
| `activeCodexAccountPinned?` | `string` | — | Identifiant du compte du dernier opérateur sélectionné manuellement. Lorsqu'il est défini, un niveau `codexAccountPriorities` supérieur ne peut pas le préempter jusqu'à ce que la broche soit libérée par drainage, exclusion, suppression ou un failover/promotion explicite. Un mouvement circulaire ordinaire à l’intérieur du niveau plafonné ne le libère pas. L'écriture d'une entrée `codexAccountPriorities` libère également le pin, donc un pin créé avant qu'un ordre n'existe ne peut pas surpasser un ensemble par la suite. `GET /api/codex-auth/active` indique à la fois si le compte effectif est épinglé (`pinned`) et le compte portant le plafond (`pinnedAccountId`). |
| `autoSwitchThreshold?` | `number` | `80` | Seuil d'utilisation pour la commutation proactive. `quota` peut réévaluer les requêtes non liées lors de leur prochaine requête. Les tâches liées conservent leur compte au-delà du seuil par défaut (`pool.cacheAffinity`) jusqu'à ce que ce compte soit épuisé ou ne puisse plus servir, et ne basculent alors que vers un compte dont l'utilisation est strictement inférieure et qui dispose d'une véritable marge de quota. Définissez `pool.cacheAffinity: false` pour réévaluer aussi les tâches liées à ce seuil. `fill-first` ne l'utilise que comme seuil d'évacuation pour l'affectation des requêtes non liées ; `round-robin` ne l'utilise que pour les nouvelles affectations non liées : tant qu'un compte admissible reste sous son seuil effectif, il ignore ceux qui l'atteignent ou le dépassent, sans jamais déplacer une tâche liée pour cette raison. Le score retient la plus élevée des fenêtres de quota connues sur 5 heures, une semaine ou 30 jours. `0` désactive uniquement la commutation proactive fondée sur l'utilisation, pas l'affectation des requêtes non liées ni la récupération après incident. |
| `codexAccountAutoSwitchThresholds?` | `Record<string, number>` | — | Seuils par compte remplaçant `autoSwitchThreshold` : identifiant → entier de `0` à `100`. Une entrée absente hérite du seuil global ; `0` désactive uniquement les déplacements fondés sur l’utilisation depuis ce compte. Le compte principal `__main__` est pris en charge. La carte du compte dans Codex Auth gère cette valeur. Activer la valeur spécifique au compte copie le seuil global actuel dans une valeur fixe. Cette valeur, y compris `0`, reste prioritaire après toute modification du seuil global. La désactiver envoie `threshold: null`, supprime l'entrée et rétablit l'héritage du seuil global actuel et de ses modifications futures. |
| `accountPoolStrategy?` | `"quota" \| "round-robin" \| "fill-first" \| "reset-first" \| "preserve-long-quota"` | `"quota"` | Stratégie d'affectation des requêtes Codex nouvelles ou non liées. Une requête est non liée lorsqu'elle ne possède aucune affinité active, définie par l'identifiant de la tâche parente et la portée du quota . Les liaisons des requêtes avec un identifiant de session (y compris les tours habituels de Codex CLI et App et les sous-agents), ou des requêtes sans session ancrées sur leur parent immédiat, peuvent survivre à un redémarrage normal du proxy jusqu’à 24 heures d’inactivité, si l’enregistrement final de l’affinité à l’arrêt réussit. Les chaînes sans session plus profondes et les liaisons à la connexion principale de Codex App restent en mémoire uniquement et sont réattribuées après le redémarrage ; une expulsion, la suppression du compte, une reconnexion, un plantage ou une réinitialisation de l’affinité peuvent laisser une tâche non liée. `quota` sélectionne le compte admissible le moins utilisé lorsqu'aucun compte actif n'existe, conserve un compte actif admissible sous `autoSwitchThreshold` et, une fois le seuil franchi, peut déplacer une requête non liée. Les tâches liées suivent `pool.cacheAffinity` (activé par défaut) : elles restent jusqu'à ce que le compte soit épuisé (utilisation connue à 100 %) ou ne puisse plus servir, et ne se relient alors qu'à un compte dont l'utilisation est strictement inférieure et qui dispose d'une véritable marge de quota. Définissez le drapeau à `false` pour relier de manière proactive une tâche liée à un compte admissible moins utilisé au seuil, toujours sous la même contrainte de destination. `round-robin` répartit équitablement les requêtes non liées entre les comptes admissibles sous leur `autoSwitchThreshold` effectif, ou entre tous les comptes admissibles s'ils ont tous atteint ou dépassé leur seuil ; `fill-first` continue de les attribuer au compte actif jusqu'à sa temporisation, son indisponibilité ou le seuil d'évacuation configuré.  `reset-first`: Parmi les comptes sous le seuil, privilégier le prochain reset de 5 heures ou hebdomadaire. Les tâches liées suivent la politique d’affinité configurée. Les quotas de modèles indépendants suivent l’ordre de consommation. Les resets mensuels ne déterminent pas cet ordre. `preserve-long-quota` privilégie les comptes avec quota court uniquement prouvé, puis hebdomadaire, puis mensuel, et enfin ceux dont la topologie est inconnue. À catégorie égale, il privilégie le reset futur le plus proche de la fenêtre la plus longue, puis le reset court si tous les comptes à égalité le déclarent, puis l'utilisation la plus faible. Il filtre d'abord les comptes disposant d'une marge de quota ; sans aucun, il revient à l'utilisation la plus faible. Les règles d'admissibilité, de priorité, de seuil et de libération de l'affinité restent applicables ; les portées de quota indépendantes des modèles suivent l'ordre d'utilisation. |
| `pool.cacheAffinity?` | `boolean` | `true` | Ordre d'affinité de cache pour les threads Codex liés, indépendant de `pool.kernel`. Activé par défaut ; omettre la clé ou la définir à `true` conserve la liaison, et une valeur autre que `false` est lue comme activée. Une liaison active prime sur la marge de quota : `quota` ne déplace pas le thread simplement parce que l'utilisation a franchi `autoSwitchThreshold`, car déplacer une conversation liée jette le cache d'invites isolé par compte. Le thread quitte encore le compte s'il ne peut plus servir — suspendu, inutilisable, exclu du plan, identifiants invalides, génération remplacée, TTL expiré, refus de quota 429/402, ou réellement épuisé (utilisation connue à 100 %) — et seulement vers un compte dont l'utilisation est strictement inférieure et qui dispose d'une véritable marge de quota. Un compte dont l'utilisation est inconnue n'est jamais choisi comme destination d'une tâche liée. Si tous les comptes dépassent le seuil, la tâche liée reste, car aucune destination n'est meilleure. Définissez `false` pour rétablir la réaffectation au seuil, toujours sous la même contrainte de destination. L'affinité est un réordonnancement, pas un verrouillage. |
| `accountPoolStickyLimit?` | `number` | `1` | Nombre d'affectations de tâches nouvelles ou non liées conservées sur une même sélection tournante avant de passer à la suivante ; le compteur avance lorsqu'une tâche est liée, et non après une réponse réussie en amont. Plage : 1–100. |
| `upstreamFailoverThreshold?` | `number` | `3` | Nombre d'échecs transitoires consécutifs avant le basculement des futures nouvelles sessions. Réglez `0` pour désactiver ce mécanisme. Pour les requêtes Responses ordinaires et les envois compacts natifs, les échecs avérés d'accessibilité DNS/TCP avant connexion sont suivis au niveau du couple fournisseur-hôte : ils n'affectent jamais l'état ni la temporisation du compte, l'affinité de tâche ou de session, la sélection du compte actif ou le routage du pool, et ne sont jamais comptabilisés dans ce seuil. |
| `codexFailureWindow?` | `boolean` | `true` | Le taux d’échecs transitoires sur 60 secondes complète le compteur d’échecs consécutifs. Avec au moins 20 échantillons, un taux de 25 % ou plus marque le compte comme dégradé. Ce signal disparaît après 30 secondes à 10 % ou moins avec au moins 20 échantillons, ou dès qu’il reste moins de 20 échantillons et aucun échec. Il concerne uniquement les nouveaux fils. La politique d’épinglage manuel et les autres critères de sélection restent en vigueur. `false` conserve uniquement le compteur d’échecs consécutifs. |
| `codexPinnedTransientPolicy?` | `"hold" \| "detour-new-threads"` | `"hold"` | Quand un compte épinglé est dégradé, `hold` continue de l'utiliser et journalise un avertissement ; `detour-new-threads` ne déplace que les nouveaux fils. Un tour déjà envoyé n'est jamais renvoyé. |
| `codexWsReuseAcrossTurns?` | `boolean` | `false` | Réutilisation optionnelle du WebSocket Codex entre les tours d'un même compte et fil. Désactivé par défaut. Activé, un socket occupé est attendu au plus 750 ms et jusqu'à deux sockets restent lors d'un changement de modèle ou de palier. |
| `upstreamHostCircuitThreshold?` | `number` | `0` | Seuil facultatif du coupe-circuit pour les échecs DNS/TCP avérés avant connexion sur les requêtes Responses OpenAI natives en mode transfert et les envois compacts. `0` le désactive ; `1`–`20` ouvre, après ce nombre de requêtes logiques arrivées à leur terme, une temporisation de 30 secondes propre à l'origine du fournisseur. Tant que le circuit est ouvert, les requêtes reçoivent `503` avec `Retry-After` avant la sélection du compte ou l'envoi en amont ; après la temporisation, une requête est admise en état semi-ouvert. Les délais d'attente et les réponses HTTP ne sont jamais comptabilisés, et toute réponse HTTP ferme le circuit. Ce mécanisme s'applique uniquement au routage du pool Codex sans compte épinglé ; il reste inactif pour `codexAccountMode: "direct"` et les sélecteurs qualifiés par compte. |
| `maxInboundBodyBytes?` | `number` | `0` | Limite en octets de la taille décodée d'un corps JSON entrant par requête. Une valeur absente ou `0` conserve les 256 MiB par défaut ; la valeur configurée est bornée à 1–512 MiB. Redémarrage requis. Un dépassement produit un HTTP 413 local avec le code `inbound_body_too_large`. Une limite effective supérieure à 256 MiB active aussi le contrôle partagé `maxConcurrentInboundBodyBytes` ; relever la limite par requête ne relève pas à lui seul le budget partagé. Routes concernées et détails : [admission des corps entrants](/fr/reference/inbound-body-admission/). |
| `maxConcurrentInboundBodyBytes?` | `number` | `1073741824` (1 GiB) | Budget partagé d'admission facultatif de premier niveau, en octets, toujours utilisé pour les corps compressés et, pour les autres, uniquement si la valeur effective de `maxInboundBodyBytes` dépasse 256 MiB. Une valeur absente, `0` ou invalide utilise la valeur par défaut de 1 GiB. Les entiers positifs valides sont bornés à 512 MiB–2 GiB (`536870912`–`2147483648`) lors de leur utilisation. Redémarrage requis ; tous les écouteurs d'un processus partagent un seul budget. Il s'agit d'un décompte d'admission, pas d'une préallocation mémoire, d'une limite RSS ou d'un dimensionnement automatique selon la RAM. Choisir 2 GiB exige une décision explicite de l'opérateur. Voir [l'admission des corps entrants](/fr/reference/inbound-body-admission/) pour l'exemple, les compromis de file et de cycle de vie des réponses, et la raison pour laquelle le budget par défaut ne permet que deux envois complets de 512 MiB avant l'analyse. |
| `modelCacheTtlMs?` | `number` | `300000` | Fenêtre de fraîcheur pour le cache `/models` par fournisseur. |
| `cacheRetention?` | `"none" \| "short" \| "long"` | Anthropic direct : `"long"` ; autres points de terminaison compatibles Anthropic : `"short"` | Politique Anthropic de mise en cache des invites : désactivée, éphémère pendant 5 minutes ou étendue à 1 heure. Sans valeur, les requêtes vers `api.anthropic.com` (clé API ou pools de comptes OAuth) utilisent un TTL d’une heure ; les passerelles et points de terminaison compatibles gardent 5 minutes. Une valeur explicite l’emporte toujours. |
| `tokenGuardian?` | `OcxTokenGuardianConfig` | désactivé | Politique facultative d'actualisation proactive OAuth et de préchauffage des comptes Codex. |

Pour ces stratégies, le seuil effectif de chaque compte est son entrée `codexAccountAutoSwitchThresholds` si elle existe, sinon le seuil global `autoSwitchThreshold`. Une valeur de zéro désactive uniquement le basculement proactif selon l'utilisation ; la liaison au démarrage, le verrouillage strict, le cooldown, les droits d'accès au modèle et la reprise après échec restent appliqués.

Les noms des sélecteurs sont des étiquettes publiques choisies par l'utilisateur ; opencodex ne leur attribue aucune sémantique de rôle de compte.
Les clés `codexAccountNamespaces` comportent de 1 à 64 caractères. Elles commencent et se terminent par une
lettre ou un chiffre ASCII et ne contiennent que des lettres, des chiffres, `.`, `_` ou `-`. Les noms réservés
des objets JavaScript sont rejetés. Chaque valeur est soit l'identifiant valide d'un compte du pool (jamais la valeur interne `__main__`),
soit `"@main"` pour le compte Codex Desktop. Les collisions avec les fournisseurs et les noms réservés `openai` / `combo` / `policy`
sont vérifiées sans tenir compte de la casse. Un combo avec espace de noms ou un alias de profil de routage ne peut pas reprendre un sélecteur
comme préfixe d'espace de noms ; les identifiants de pool configurés et les cibles de sélecteur ne peuvent pas non plus reprendre un sélecteur.
Gardez confidentiels les identifiants bruts des comptes et les adresses e-mail : le sélecteur constitue le nom public. Consultez
[Configuration du routage](/fr/reference/configuration/routing/) pour le comportement et la priorité de la sélection exacte.

Le contrôle Codex Auth du tableau de bord gère les mappages qui possèdent un champ `codexAccountPickerEnabled` explicite.
L'activation d'un mappage géré vide crée des sélecteurs qui protègent la confidentialité. Les comptes ajoutés ultérieurement étendent ce mappage,
même lorsque les lignes du sélecteur sont masquées, sans renommer les sélecteurs existants. Un mappage écrit manuellement qui omet
ce drapeau reste manuel et n'est jamais étendu automatiquement. La suppression d'un compte conserve son mappage afin que les routes exactes
échouent de manière sûre tant que le compte manque ; l'ajout ultérieur du même identifiant restaure le sélecteur public existant
au lieu d'en attribuer un nouveau.

## Fournisseurs OpenAI réservés

`openai` et `openai-apikey` sont des identifiants réservés fixes. Par défaut, `openai.codexAccountMode` vaut `"pool"`
et sélectionne le compte principal ou l'un des comptes ajoutés ; `"direct"` utilise uniquement la connexion actuelle de l'appelant ou du compte principal.
La route API utilise exclusivement sa clé API ou son pool de clés configuré. Employez un modèle sans préfixe ou `openai-apikey/<model>` :
aucun repli d'identifiants entre les routes n'est effectué. Les lignes API GPT-5.6 indiquent un contexte de 1 050 000 et une entrée maximale de 922 000.
Les identifiants virtuels Pro sont réécrits vers le modèle de protocole de base avec `reasoning.mode: "pro"`.

`openaiProviderTierVersion: 2` marque la projection actuelle fondée sur un fournisseur unique. Avant de migrer une
configuration v1 distribuée, opencodex crée `config.json.pre-openai-tiers-v2.bak` sans remplacer une
sauvegarde dont le contenu diffère, puis réécrit en identifiants sans préfixe les identifiants sélectionnés connus de l'ancien espace de noms.

## Entrées de fournisseur (`OcxProviderConfig`)

| Champ | Type | Signification |
| --- | --- | --- |
| `adapter` | `string` | L'un des `openai-chat`, `openai-responses`, `anthropic`, `google`, `kiro`, `cursor`, `ollama-native`, `azure-openai` (ou alias `azure`). |
| `baseUrl` | `string` | URL de base de l'API en amont. La plupart des points de terminaison fixes intégrés ignorent une valeur incompatible ; les préréglages de clés protégés contre les collisions préservent une ancienne destination personnalisée portant le même nom. |
| `cacheAffinity?` | `"auto" \| "session" \| "turn" \| "off"` | Préférence pour la clé du dernier tour réussi ; nécessite au moins deux entrées de clé et exclut OAuth/forward. Par défaut : `auto`. Les refus locaux conservent la liaison ; un refus amont ne libère que la liaison du fournisseur et de l’entrée qui ont servi. Voir le [contrat complet en anglais](/reference/configuration/providers/#provider-entries-ocxproviderconfig). |
| `requestPacing?` | `{ enabled, requestsPerMinute?, minIntervalMs?, maxConcurrentRequests?, models?, keySelection?, keys? }` | Cadencement facultatif du démarrage des requêtes sortantes côté client, distinct de l’utilisation, de la facturation et des indicateurs de limitation en amont. `maxConcurrentRequests` est une limite entière positive des requêtes en cours ; une règle fournisseur ou modèle peut utiliser uniquement cette limite. Les limites du fournisseur s’appliquent à tous ses modèles, tandis que les entrées `models` ciblent les identifiants exacts des modèles en amont et peuvent ajouter du délai ou réduire la concurrence. L’attente dans la file ne consomme pas le délai d’expiration des en-têtes de réponse en amont. Les requêtes HTTP et les distributions explicites `fetchResponse`/`runTurn` des adaptateurs sont couvertes. Avec une limite de concurrence, un tour Responses WebSocket canonique utilise HTTP/SSE afin de libérer la capacité à la fin, en cas d’erreur ou d’annulation du corps de réponse. Pour les adaptateurs `runTurn`, dont Cursor, la limite compte les tours actifs plutôt que les envois physiques : RunSSE et BidiAppend peuvent se chevaucher dans un même tour, tandis qu’un autre tour attend. Les envois suivants respectent toujours les intervalles de démarrage. Ce réglage ne s’applique pas aux appels à un service `jev-decision`, y compris les tests de connexion. |
| `requestPacing.keySelection?` | `"active"`, `"round-robin"` | Sélection des clés pour les requêtes normales : `active` par défaut conserve la clé enregistrée et la rotation sur erreur ; `round-robin` répartit les allocations entre les clés disponibles sans modifier la sélection enregistrée. Cela équilibre les allocations, pas les jetons ni les coûts. |
| `requestPacing.keys?` | `{ requestsPerMinute?, minIntervalMs?, maxConcurrentRequests? }` | Limites uniformes par référence de clé : RPM, intervalle minimal et concurrence, partagées entre modèles et cumulées avec les plafonds fournisseur et modèle. Les références identiques partagent leur capacité ; plusieurs références du même projet ne garantissent pas des quotas indépendants. TPM et quotas quotidiens ne sont pas gérés. |
| `connectTimeoutMs?` | `number` | Délai de réception des en-têtes pour ce fournisseur, en millisecondes. Entier de 0 à 2147483647. Sur les chemins compatibles, `0` désactive ce délai. Si le champ est omis, la valeur globale s’applique. Envoyez `null` dans `PATCH /api/providers?name=<provider>` pour supprimer la surcharge. |
| `stallTimeoutSec?` | `number` | Délai d’inactivité par fournisseur, en secondes. Pour les flux acheminés via un adaptateur, le délai se mesure entre les événements du fournisseur analysés par l’adaptateur. Choisissez une valeur supérieure au plus long intervalle attendu entre deux événements. Entier de 0 à 2147483. Sur les chemins compatibles, `0` désactive ce délai. Si le champ est omis, la valeur globale s’applique. Envoyez `null` dans le même PATCH pour supprimer la surcharge. Les requêtes Responses en mode passthrough utilisent les délais globaux. |
| `responsesPath?` | `string` | Chemin de ressource relatif pour les requêtes d'authentification par clé `openai-responses`. Il doit commencer par `/` et ne contenir aucun schéma, requête ou fragment. |
| `chatCompletionsPath?` | `string` | Chemin de ressource relatif pour les requêtes `openai-chat`, miroir de `responsesPath` et soumis aux mêmes règles de forme. Nécessaire lorsqu'un même service en amont sert Chat Completions et Responses sous des préfixes différents : un override wire par modèle change l'adaptateur sans toucher `baseUrl`, donc sans ce réglage une requête Chat activée serait envoyée vers la base Responses. L'exemple fourni est Z.AI. |
| `upstreamWebsocket?` | `boolean` | Active le transport Responses WebSocket en amont pour les requêtes `openai-responses` (désactivé par défaut). N'est honoré que pour l'amont first-party `https://api.openai.com/v1` ; les points de terminaison des fournisseurs personnalisés utilisent toujours HTTP/SSE borné, car Bun ne peut pas appliquer de limite de taille aux messages WebSocket entrants avant d'avoir alloué le message complet. Pour le fournisseur canonique ChatGPT `openai`, l'omettre conserve le WebSocket en amont sur les tours éligibles, `false` envoie les tours en streaming via HTTP/SSE, et `true` est refusé ; avec `false`, le pilotage et l'injection natifs en cours de tour sont indisponibles. Ce champ est indépendant du réglage `websockets` côté client et ne change ni le point de terminaison ni les identifiants. Une base HTTP reste en SSE ; les chemins qui ne sont pas Responses et les requêtes `openai-chat` restent en HTTP. |
| `upstreamWebsocketCooldown?` | `boolean` | Désactivé par défaut. Politique de transport optionnelle et locale au processus pour la voie WebSocket canonique Codex en Pool (`openai` forward, mode pool). Après l'éligibilité WebSocket habituelle et avant d'acquérir un socket, deux déconnexions qualifiées distinctes (socket fermé ou en erreur après l'envoi, avant tout événement applicatif amont) dans une fenêtre glissante de 300 secondes ouvrent une préférence HTTP/SSE de 120 secondes pour une fenêtre de conversation lorsque `x-codex-window-id` est présent et borné, sinon pour le compte final du pool ; la destination canonique et la route de sortie effective complètent la clé. Les échecs de numérotation, annulations de l'appelant, délais locaux, refus de protocole, échecs de quota et déconnexions après événement ne comptent pas ; la première réponse applicative amont (y compris `error` ; les trames de contrôle de métadonnées ou de quota ne comptent pas) est enregistrée comme un succès et efface l'état sans attendre la fin terminale, les résultats HTTP n'apportent aucune preuve WS, et après expiration de la préférence une seule sonde générationnelle est autorisée tandis que les tours concurrents restent en HTTP. Seuls les corps HTTP complets et rejouables sont redirigés ; HTTP explicite, continuations réservées à WS et pilotage ou injection natifs actifs ne sont jamais redirigés. Pendant une préférence HTTP, les tours ordinaires ne peuvent pas utiliser le pilotage ou l'injection natifs en cours de tour car ce transport est réservé à WebSocket. Enregistrez l'option à `false` pour désactiver les futurs refroidissements ; un redémarrage efface seulement l'historique du processus courant. L'état reste en mémoire, limité à 512 clés, sans minuteur et non persisté. Sur une version dépourvue de cette option, un écrasement complet ultérieur du fournisseur peut perdre la valeur enregistrée. Chaque clé API a son propre état et les requêtes locales sans clé en partagent un. La page des journaux affiche ces tours en HTTPS/SSE avec le motif « déconnexions récentes ». Un plugin amont qui ne réécrit que les requêtes WebSocket ne les voit pas. |
| `supportsServiceTier?` | `boolean` | Repli à trois états pour la capacité `service_tier`. `true` : le mode rapide peut injecter le champ et les valeurs de l’appelant sont conservées. `false` : le champ est retiré et jamais injecté, et aucune déclaration précise de modèle ne peut le réactiver. Absent : le fournisseur n’est pas classé ; les valeurs de l’appelant sont conservées intactes et le mode rapide n’injecte rien, sauf pour un modèle exact activé. Le registre classe OpenAI canonique comme `true`, et DeepSeek ainsi que Volcengine Ark comme `false`. Ne le définissez explicitement que pour les passerelles personnalisées qui prennent réellement en charge les niveaux. Les routes Chat exigent en plus une autorisation globale ou propre au modèle. |
| `modelSupportsServiceTier?` | `Record<string, boolean>` | Remplacements de capacité par identifiant exact de modèle en amont. La valeur exacte `true` autorise ce modèle Chat même sans `chatServiceTier` ; `false` restreint les valeurs globales et l’autorisation Chat. Une valeur globale explicite `supportsServiceTier: false` reste fermée et ne peut pas être réactivée. Les modèles non déclarés suivent le comportement global. La requête de gestion `PATCH /api/providers` fusionne les entrées et accepte `null` pour en supprimer une. |
| `chatServiceTier?` | `boolean` | Active globalement la sérialisation de `service_tier` sur `/chat/completions`. Des modèles exacts peuvent aussi l’activer avec `modelSupportsServiceTier` ; les modèles non déclarés restent bloqués lorsque ce champ est absent ou faux. |
| `preserveResponsesReasoningContent?` | `boolean` | Conserve le contenu de raisonnement en texte brut dans les éléments de raisonnement Responses relus, au lieu de l'effacer comme l'exige le moteur ChatGPT. Activez cette option pour les services en amont dont le contrat accepte la relecture du raisonnement, comme DeepSeek. Les enveloppes `ocxr1` créées par le proxy sont toujours supprimées. |
| `messagePhaseInference?` | `boolean` | Désactivé par défaut. Sur les flux Responses transmis tels quels, déduit les phases de message `commentary`/`final_answer` absentes. Le préréglage `omlx` le fixe à `true` quand le champ est omis, et un `false` explicite le désactive. Un fournisseur enregistré sous un autre nom, par exemple un second serveur oMLX, doit définir `true` explicitement. |
| `disabled?` | `boolean` | Conserve le fournisseur sur le disque, mais l'exclut du routage et des listes de modèles et de catalogues. |
| `apiKey?` | `string` | Clé API, ou référence `${ENV_VAR}` / `$ENV_VAR` résolue au moment de la requête. |
| `apiKeyTransport?` | `"x-api-key" \| "bearer"` | Style de l'en-tête de clé Anthropic. La valeur par défaut est l'en-tête natif `x-api-key` ; ce champ n'est valable que pour les fournisseurs `anthropic` authentifiés par clé. |
| `apiKeyPool?` | `ApiKeyPoolEntry[]` | Pool multi-clés. `apiKey` reflète l'entrée active ; chaque élément a `id`, `key`, `label` facultatif et `addedAt` numérique facultatif. |
| `defaultModel?` | `string` | Modèle utilisé lorsque ce fournisseur est sélectionné sans modèle explicite. |
| `models?` | `string[]` | Liste initiale ou de repli. Avec `liveModels: false`, une liste `models` non vide est suivie de `retainModels` ; si `models` est vide ou absent, la liste commence par `defaultModel` (si configuré), puis `retainModels`, en conservant la première occurrence de chaque identifiant. |
| `liveModels?` | `boolean` | Récupère le catalogue actif au démarrage et lors de la synchronisation (true par défaut). Les fournisseurs personnalisés utilisent `${baseUrl}/models` ; les fournisseurs intégrés peuvent employer une URL de registre et un filtre. |
| `modelDiscovery?` | `{ profile?: "codex-catalog", skipInvalidRows?: boolean }` | Pour un fournisseur HTTP personnalisé, `codex-catalog` ajoute `client_version` et lit `slug` et `context_window` dans `models[]`. Omettez `profile` pour garder le format standard. Compatibilité de la découverte en direct pour une passerelle dont la liste `/models` contient des lignes mal formées. Par défaut, une seule ligne invalide fait rejeter toute la liste, et l'avertissement indique la première ligne invalide et le nombre de lignes invalides. Avec `skipInvalidRows: true`, les lignes qui ne sont pas des objets ou dont l'id est absent, non textuel, vide ou invalide sont ignorées, et un avertissement unique indique combien l'ont été, jamais leur contenu. Les limites de taille et de nombre de lignes comptent toutes les lignes reçues ; la déduplication, les filtres du fournisseur et le retrait du préfixe d'id s'appliquent aux lignes restantes. Si des lignes ont été ignorées et qu'il n'en reste aucune, la liste est toujours rejetée au lieu d'être traitée comme un catalogue vide. Une sauvegarde vers la même destination qui l'omet le conserve ; un changement de destination le supprime. Sans rapport avec le bloc `modelDiscovery` de premier niveau, qui stocke l'état de la politique des nouveaux modèles. |
| `selectedModels?` | `string[]` | Liste autorisée du catalogue après la découverte. Non vide expose uniquement ces identifiants ; vide ou omis expose tous les modèles découverts. |
| `contextWindow?` | `number` | Repli contextuel à l’échelle du fournisseur lorsque les métadonnées en amont sont absentes ; sinon, un plafond qui conserve des métadonnées en direct plus petites. Le tableau de bord Modèles expose cela séparément de `providerContextCaps`. |
| `modelContextWindows?` | `Record<string, number>` | Valeurs de repli ou plafonds de contexte par modèle. Ils remplacent `contextWindow` : une fenêtre inconnue utilise la valeur configurée, tandis que des métadonnées actives plus faibles restent déterminantes. |
| `inferContextWindow?` | `boolean` | Fournisseurs personnalisés uniquement, désactivé par défaut. `true` complète une fenêtre absente à partir des métadonnées embarquées du modèle ; c’est une estimation, pas la capacité vérifiée du relais. |
| `modelInputModalities?` | `Record<string, string[]>` | Conseils de saisie par modèle tels que `["text"]` ou `["text", "image"]`. |
| `modelMaxInputTokens?` | `Record<string, number>` | Limites d'entrée maximales positives par modèle utilisées pour les conseils de compactage automatique du catalogue. |
| `modelAutoCompactTokenLimits?` | `Record<string, number>` | Budgets souples de compactage automatique par modèle, sous forme d'entiers sûrs positifs. Ils peuvent uniquement abaisser l'enveloppe effective de 90 % du contexte ou de l'entrée maximale et sont omis lorsqu'aucune fenêtre de contexte effective n'est déterminée. Pour le fournisseur canonique `openai`, les clés doivent être les identifiants exacts de modèles natifs pris en charge, sans préfixe de fournisseur ni de sélecteur de compte. PATCH fusionne les entrées ; `null` supprime une clé, tandis que `null` pour le champ entier efface la table. Ces marqueurs `null` sont réservés à PATCH. Pour les modèles OpenAI natifs conservés dans le catalogue, relever ou supprimer la limite permet de recalculer le seuil uniquement si le modèle, la fenêtre de contexte et le seuil réduit correspondent aux valeurs enregistrées par opencodex. Les seuils inférieurs d’origine, modifiés ailleurs ou sans trace de réduction sont préservés. La taille de la fenêtre reste inchangée. |
| `defaultMaxOutputTokens?` | `number` | Solution de secours `openai-chat` à l’échelle du fournisseur lorsque le client omet `max_output_tokens`. Si la limite de sortie est inconnue, DSH omet `maxTokens`. Les clients qui exigent un budget utilisent `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))`. |
| `modelMaxOutputTokens?` | `Record<string, number>` | Budgets de repli `openai-chat` positifs par modèle ; les correspondances exactes ou par motif priment sur la valeur par défaut du fournisseur. |
| `modelCosts?` | `Record<string, ProviderCostOverlay>` | Prix affichés par modèle (USD par 1M de jetons), indexés par l'identifiant exact du modèle en amont de ce fournisseur — et non par un identifiant de fournisseur ni par une étiquette routée `provider/model`, par exemple `{ "deepseek-v4-flash": { "input": 0.14, "output": 0.28, "cacheRead": 0.0028, "cacheWrite": 0 } }`. Tout identifiant de modèle constitue une clé valide : les fournisseurs personnalisés peuvent cibler n'importe quel point de terminaison compatible avec OpenAI au moyen de l'adaptateur `openai-chat`, et les identifiants de fournisseur locaux ou internes fonctionnent même s'ils sont absents des catalogues intégrés. Les prix configurés par l'utilisateur priment sur les catalogues intégrés dans les estimations des pages Journaux (`~$`) et Utilisation. Les entrées historiques sont recalculées à partir de la surcharge actuelle ; modifier un prix peut donc changer les totaux antérieurs. L'ordre de repli est le suivant : `modelCosts` défini par l'utilisateur → catalogue jawcode → surcharge des prix attendus → repli propre au fournisseur au niveau du modèle. Une surcharge utilisateur explicitement définie à zéro produit une estimation nulle connue ; supprimez cette entrée pour rétablir la tarification automatique. Les prix de catalogue entièrement nuls restent soumis au repli. Chaque tarif doit être un nombre fini positif ou nul, inférieur ou égal à 1 000 000 (USD par 1M de jetons) ; les lignes hors plage sont rejetées par l'interface de gestion et ignorées au chargement. Ces valeurs servent uniquement à l'estimation lors de l'affichage : les surcharges n'affectent jamais le routage, la sélection des comptes, les quotas ni la facturation. |
| `headers?` | `Record<string, string>` | En-têtes supplémentaires en amont. L'autorisation, les cookies, les en-têtes de clé API, les nouvelles lignes intégrées et les noms invalides sont rejetés. Les appels à un service `jev-decision`, y compris les tests de connexion, ignorent ces en-têtes et utilisent `User-Agent: opencodex`. |
| `openRouterRouting?` | `OpenRouterProviderRouting` | Préférences OpenRouter `order`, `only` et `allowFallbacks` par défaut ; valable uniquement pour les OpenRouter canoniques avec `openai-chat`. |
| `modelOpenRouterRouting?` | `Record<string, OpenRouterProviderRouting>` | Remplacements exacts de l'ID de modèle qui remplacent la préférence OpenRouter à l'échelle du fournisseur. |
| `vercelGatewayRouting?` | `VercelGatewayRouting` | Préférences Vercel AI Gateway par défaut pour `order`, `only` et `sort` (`"cost"` \| `"ttft"` \| `"tps"`) ; valables uniquement pour le fournisseur Vercel AI Gateway canonique avec `openai-chat`. |
| `authMode?` | `"key" \| "forward" \| "oauth" \| "local"` | Mode d'authentification (`key` par défaut). Les identifiants OAuth ou d'abonnement sont stockés hors de `config.json` ; `local` est réservé aux fournisseurs dont l'entrée de registre l'autorise. |
| `codexAccountMode?` | `"pool" \| "direct"` | Réservé au fournisseur canonique `openai` ; la valeur par défaut est Pool. Le mode Direct contourne l'état du pool. |
| `codexDaybreakModel?` | `string` | Ce réglage concerne uniquement le fournisseur intégré de connexion Codex (`providers.openai.codexDaybreakModel`). Sur un autre fournisseur, l’enregistrement est refusé et une valeur ajoutée au fichier à la main est ignorée avec un avertissement. Modèle utilisé pour Daybreak Blue avec la connexion Codex. Par défaut, le modèle le plus récent confirmé pour Blue par le compte sélectionné est choisi. Si le modèle imposé est indisponible, la requête est arrêtée avant la génération. Une valeur mal formée dans un fichier modifié à la main est ignorée avec un avertissement et la sélection automatique s’applique. Les nouvelles valeurs invalides sont refusées à l’enregistrement. Le proxy demande `access_programs.cyber=daybreak_blue`. |
| `refreshPolicy?` | `"proactive" \| "lazy-only" \| "disabled"` | Remplace la politique Token Guardian de ce fournisseur OAuth. |
| `reasoningEfforts?` | `string[]` | Libellés d'effort de raisonnement Codex à annoncer et à envoyer pour tout le fournisseur. Pour les fournisseurs utilisant l'adaptateur `google`, une échelle configurée déclare également la capacité `thinkingLevel` : les requêtes directes et Vertex sans image envoient l'effort sélectionné dans `generationConfig.thinkingConfig.thinkingLevel`, tandis que Cloud Code Assist utilise le chemin propre à son enveloppe. |
| `modelReasoningEfforts?` | `Record<string, string[]>` | Libellés propres à chaque modèle. Une liste vide masque le contrôle de l'effort. Comme pour `reasoningEfforts`, chaque échelle configurée avec l'adaptateur `google` déclare la capacité `thinkingLevel` ; les requêtes directes et Vertex sans image utilisent le chemin Gemini à plat, tandis que Cloud Code Assist l'envoie dans son enveloppe de requête. |
| `modelSupportsReasoningSummaries?` | `Record<string, boolean>` | Définissez un modèle sur `false` pour arrêter la publicité des résumés et supprimer les champs de livraison du résumé. |
| `modelReasoningSummaryDelivery?` | `Record<string, "sequential" \| "sequential_cutoff" \| "concurrent" \| "concurrent_cutoff">` | Énumération de livraison des réponses par modèle ; réécrit un champ de livraison existant. |
| `modelAdapters?` | `Record<string, string>` | Remplacement du protocole `openai-chat` ou `openai-responses` par modèle pour les passerelles multiprotocoles. Les entrées explicites priment sur les valeurs par défaut du registre. Le préréglage OpenCode Go sélectionne Responses pour `gpt-5.6-luna` tout en laissant les modèles apparentés sur leurs protocoles documentés ; DeepSeek peut sélectionner Responses natif pour `deepseek-v4-flash` ; GitHub Copilot déclare des valeurs par défaut limitées à Responses pour ces modèles (`gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`), car ces modèles rejettent `/chat/completions` pour le trafic des agents. `gpt-6-sol`, `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra` utilisent aussi Responses comme valeur par défaut préventive intégrée ; aucun rejet n'a été observé pour eux et la présence des modèles GPT-6.2/6.3 dans Copilot n'est pas vérifiée. Les modèles sans valeur intégrée par défaut, comme `gpt-5.4-nano`, peuvent être activés ici. Les services en amont à protocole unique et le transfert canonique ChatGPT rejettent ces remplacements. |
| Activation Responses xAI (tableau de bord) | interrupteur | Pour `xai` uniquement, définit ou efface atomiquement les entrées `modelAdapters` de `grok-4.5` et `grok-4.6`. Une seule entrée apparaît comme un état mixte jusqu’à la prochaine écriture. Les autres remplacements et le comportement des tiers restent inchangés. Grok 4.7 utilise Responses par défaut sur OAuth via le registre et peut passer à Chat avec une entrée explicite `modelAdapters["grok-4.7"] = "openai-chat"`. |
| `xaiResponsesXSearch?` | `boolean` | Désactivé par défaut. Sur une destination xAI Responses, ajoute la déclaration `x_search` hébergée par le fournisseur uniquement lorsqu’un outil `web_search` actif subsiste après la normalisation finale de la requête. Les déclarations existantes ne sont pas dupliquées, les sélecteurs `tool_choice`/`allowed_tools` de l’appelant ne sont jamais élargis, et cette option est distincte des options `search.xSearch` du service auxiliaire de recherche web. |
| `modelPreferHostedTools?` | `Record<string,string[]>` | Activation explicite par modèle exact pour les passerelles Responses hors transfert qui réservent un espace de noms aux outils hébergés. Seul `["image_generation"]` est actuellement accepté ; le modèle correspondant doit utiliser le protocole `openai-responses` et prendre en charge cet outil hébergé. Le proxy supprime les déclarations clientes `image_gen` en conflit et réécrit leurs sélecteurs afin de préserver le choix d'outil de l'appelant. Pour les modèles virtuels `-pro` de l'API OpenAI, l'identifiant public sélectionné est comparé en premier et l'identifiant résolu du modèle de base sur le protocole sert de repli. `modelAdapters` résout d'abord l'identifiant public, puis celui de base ; la seconde résolution détermine le protocole final. Les autres modèles conservent le comportement normal des alias. |
| `annotateEmptyToolOutputs?` | `boolean` | Remplace un résultat d’outil présent mais vide par un court marqueur avant qu’il n’atteigne le modèle, afin qu’un résultat vide ne soit pas interprété comme manquant. S’applique aux chaînes vides et aux tableaux de parties contenant uniquement du texte ; les parties d’image, de fichier et chiffrées ne sont jamais modifiées. La valeur par défaut issue du registre intégré est `true` pour DeepSeek ; dans les autres cas, elle n’est pas définie. Définissez `false` pour exclure un fournisseur : une valeur `false` explicite est conservée lors des modifications ultérieures qui omettent ce champ. `PATCH /api/providers?name=<provider>` accepte `true`, `false` ou `null` pour effacer le remplacement et revenir au comportement par défaut du registre. |
| `reasoningEffortMap?` | `Record<string, string>` | Alias de fil à l'échelle du fournisseur pour les étiquettes de raisonnement. Mappez une étiquette à `"__omit__"` pour supprimer complètement le champ de raisonnement de la requête en amont (par exemple pour les modèles Ollama dont le gabarit de conversation exige l'omission de `reasoning_effort` pour activer le mode de raisonnement approfondi). |
| `modelReasoningEffortMap?` | `Record<string, Record<string, string>>` | Alias de fil par modèle pour les étiquettes de raisonnement. Mappez une étiquette à `"__omit__"` pour supprimer complètement le champ de raisonnement de la requête en amont. |
| `reasoningWireFormat?` | `"gateway-object"` | Pour les passerelles compatibles avec OpenAI qui acceptent `reasoning: { enabled, effort }` au lieu de `reasoning_effort`. Le préréglage ClinePass définit ce champ automatiquement. |
| `noReasoningModels?` | `string[]` | Modèles qui rejettent les paramètres reasoning/thinking. |
| `noTemperatureModels?` | `string[]` | Modèles qui rejettent `temperature` spécifié par l’appelant. |
| `noTopPModels?` | `string[]` | Modèles qui rejettent `top_p` spécifié par l’appelant. |
| `noStopModels?` | `string[]` | Modèles qui rejettent `stop` spécifié par l’appelant. L’adaptateur `openai-chat`, le passthrough Chat et le passthrough Responses omettent ce champ pour ces identifiants. Le préréglage `xai` intégré y liste ses modèles de raisonnement (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`), que xAI documente comme le refusant ; `grok-4.20-0309-non-reasoning`, `grok-composer-2.5-fast` conservent le `stop` de l’appelant. |
| `noPenaltyModels?` | `string[]` | Modèles qui rejettent les pénalités presence/frequency. Le préréglage `xai` intégré y liste ses modèles de raisonnement (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`), que xAI documente comme les refusant ; les identifiants sans raisonnement conservent les pénalités de l’appelant. |
| `noStructuredOutputModels?` | `string[]` | ID de modèle exact dont le point final `openai-chat` rejette `response_format`. Seule une correspondance exacte du modèle demandé omet le champ ; la traduction à sortie structurée reste activée pour tous les autres modèles `openai-chat`. |
| `noJsonSchemaModels?` | `string[]` | ID de modèle exact dont le point final `openai-chat` rejette un `response_format` `json_schema` mais accepte encore `json_object`. Une telle requête est rétrogradée vers `json_object` au lieu d’être supprimée, donc un appelant qui demande du JSON en reçoit toujours. `noStructuredOutputModels` l’emporte quand un modèle figure dans les deux listes. Les préréglages `opencode go` et `opencode zen` l’embarquent pour leurs routes DeepSeek. |
| `foldDeveloperRoleToSystem?` | `boolean` | Indique si une destination `openai-chat` accepte le rôle `developer`. `foldDeveloperRoleToSystem` non défini envoie `system`, `true` envoie `system` et `false` envoie `developer`. Non défini signifie que rien n'a été enregistré pour cette destination ; `true` enregistre un service en amont qui refuse le rôle ; `false` en enregistre un qui l'accepte. Si `singleLeadingSystemMessage` n'est pas activé, le message conserve sa position dans la conversation ; seul le rôle change. Une destination qui refuse le rôle répond `400 role 'developer' is not allowed` et le tour ne démarre pas, d'où l'état non enregistré replié par défaut. |
| `parallelToolCalls?` | `boolean` | Contrôler les appels d’outils parallèles. Pour `openai-chat`, ils sont activés par défaut ; `false` envoie explicitement `parallel_tool_calls: false`. Les autres adaptateurs ne les annoncent que lorsque la valeur vaut explicitement `true`. |
| `terminalContinuationGuard?` | `boolean` | Active, pour un fournisseur `openai-chat`, une relance interne bornée lorsqu’un tour exploitable annonce une action puis s’arrête proprement sans appel d’outil. « Let me know if… » ne compte pas, à elle seule, comme une annonce d’action. Pour `openai-chat`, la valeur par défaut est `false`, et une valeur explicite `false` équivaut à l’absence du champ. Les fournisseurs `anthropic` ont cette relance par défaut ; `false` la désactive. Une autre relance `anthropic` reste active avec `false` : si un tour Responses disposant d’un résultat récent du navigateur se termine par le marqueur `::browser-complete` sans réponse, cette réponse est demandée une fois. Les tentatives de combinaison et les tours de compactage routés sont exclus ; les autres adaptateurs ignorent cette option. |
| `responsesItemIdRepair?` | `{ message?: string[]; reasoning?: string[]; repairMissingTerminalIds?: boolean; repairInvalidIds?: boolean }` | Réparation SSE en aval désactivée par défaut pour les identifiants d'espace réservé exacts, les identifiants de terminal manquants et (avec `repairInvalidIds`) les identifiants message/reasoning manquant du préfixe canonique `msg_`/`rs_`. Les identifiants d’appel de fonction ne sont jamais réécrits. Le DeepSeek intégré active les deux derniers par défaut. |
| `responsesSnapshotRepair?` | `boolean` | Réparation côté client désactivée par défaut pour les instantanés du cycle de vie des réponses clairsemés dans SSE et JSON. Remplit les métadonnées d'état canonique, de sortie et d'outil manquantes tandis que l'inspection brute et la persistance restent inchangées. |
| `promptCacheKey?` | `boolean` | Active pour tout le fournisseur `openai-chat` la transmission de `prompt_cache_key`. L’adaptateur transmet la clé reçue sans en inventer ; la traduction Claude Messages peut toutefois la dériver de `metadata.user_id`, ou d’un groupe modèle/système/outils sans métadonnées. Désactivé par défaut sauf dans un préréglage ; Mistral l’active selon son [contrat de cache](https://docs.mistral.ai/studio/conversations/advanced/prompt-caching). `false` explicite le désactive. N’activer que si l’amont documente ce champ, car une passerelle stricte peut répondre HTTP 400. |
| `retryOn429?` | `{ enabled?: boolean; attempts?: number; intervalMs?: number; maxIntervalMs?: number; respectRetryAfter?: boolean }` | Réservé aux fournisseurs à clé API (`authMode: "key"`). Facultatif : absent, désactivé, sauf pour OpenCode Go et Command Code sur leurs destinations canoniques et Mistral canonique avec `openai-chat` : 6 relances, intervalle de 10 s, plafond de 60 s. Un objet active la fonction ; `enabled: false` désactive aussi ces valeurs de repli. Après un HTTP 429 avant le flux, attend `Retry-After` ou l’intervalle fixe, puis renvoie la même requête avec la même clé avant le basculement. Couvre la récupération du tour texte, Responses passthrough, les ponts image/vidéo, le service web-search et les continuations terminales ; les transports `runTurn` personnalisés sont exclus. `attempts` compte les relances après le premier 429 (envois totaux = `attempts` + 1), dans un budget partagé à l’échelle de la requête. Son épuisement arrête les relances avec la même clé, puis laisse agir le basculement ou l’erreur finale ; le passthrough à clé n’a pas de basculement. Pour Mistral Chat canonique, un délai explicite supérieur à l’attente autorisée arrête la relance avec la même clé et conserve le `Retry-After` original ; une autre clé du pool peut encore servir. Pour Vertex, avec `respectRetryAfter: true`, un délai 429 supérieur à `maxIntervalMs` arrête les répétitions dans l’adaptateur et les boucles externes. Le premier HTTP 429 de recherche hébergée transmet aussi un `Retry-After` valide. Les fournisseurs restants conservent le délai plafonné. Mistral partage les échéances par identifiant/modèle, sauf avec `requestPacing.enabled: false` ou `retryOn429.respectRetryAfter: false`. Un 429 sans échéance avec une pression validée sur le budget par minute déclenche une attente prudente de 60 s, puis une seule sonde ; son succès rétablit le trafic ordinaire. Le trafic sain ne prédit pas le coût suivant. La politique utilise les allocations annoncées, exclut les allocations mensuelles connues comme épuisées, ne prédit pas une réinitialisation exacte et ne déclenche pas de compactage. Codex ne relance pas lui-même les 429. Valeurs par défaut de l’objet : `enabled: true`, `attempts: 3`, `intervalMs: 5000`, `maxIntervalMs: 60000` (attente plafonnée ; valeur maximale 600000), `respectRetryAfter: true`. |
| `transientRetryOn5xx?` | `{ enabled?: boolean; attempts?: number; holdMaxMs?: number; overloadBackoff?: "extended" }` | Relance les requêtes après un statut transitoire en amont (500, 502, 503, 504, 520, 521, 522) avant le début de la diffusion. Pour `openai-chat` et `openai-responses` avec clé, la politique est inactive si elle est omise et un objet vide active le défaut de trois envois. Pour ChatGPT canonique, seule une valeur explicite de `attempts` l’active. `enabled: false` désactive ce réglage pour les deux modes d’authentification. Dans Fournisseurs → OpenAI → Paramètres, choisissez de 0 à 9 nouvelles tentatives après le premier envoi. Sans réglage actif, le compte principal ChatGPT effectue un seul envoi et transmet un refus de capacité WebSocket avant la sortie sans retenir le flux. Pool et la compaction native conservent leur comportement de récupération habituel. `attempts` compte tous les envois en amont (1–10), y compris le premier envoi et les récupérations après réinitialisation de connexion ou via Pool. Il s’applique aussi à `/responses/compact` natif. Une requête ChatGPT autonome peut utiliser le total configuré dans les limites de la requête, du workflow et des dépenses. Par défaut, les tentatives utilisent un délai exponentiel, de base 400 ms et plafonné à 5 s, et respectent `Retry-After`. Les délais de limitation du débit relèvent de `retryOn429`. Un flux déjà engagé ne peut pas être rejoué. Chaque cible Combo compte son premier envoi prépayé dans son propre total configuré : `attempts: 1` autorise un envoi, sans rembourser la réservation ni élargir le plafond partagé. Un refus local ou une annulation avant l'envoi libère la réservation inutilisée. Pour les requêtes autonomes utilisant la connexion ChatGPT, `overloadBackoff: "extended"` espace les nouvelles tentatives après une surcharge explicite du serveur d’environ 2, 5, 10 et 20 secondes, puis de 40 secondes chacune (±20 %). Le nombre de tentatives supplémentaires se règle séparément. Un `Retry-After` pris en charge fixe le délai minimal.  `holdMaxMs`: 1000–120000 ms (default: 10000 ms). |
| `retryOnReset?` | `{ enabled?: boolean; replacements?: number }` | Fournisseurs `openai-responses` natifs, `authMode: "forward"` compris, ainsi que les requêtes Responses traduites envoyées par la voie générique avant les en-têtes reçus en amont. Remplacement facultatif d'un envoi qui a échoué alors que l'appelant n'avait rien observé : l'absence de l'option la désactive ; la présence d'un objet l'active, sauf avec `enabled: false`. Couvre les deux étapes ambiguës — une connexion rompue avant tout en-tête de réponse, et un corps SSE rompu après l'en-tête alors qu'il ne portait que des événements de contrôle. Une WebSocket canonique ChatGPT en amont qui s'est fermée ou a échoué après l'envoi de sa trame de création, avant tout événement Responses, est couverte de la même façon ; son remplacement est envoyé en HTTP. Seule une requête autonome est remplacée : `store: false`, `input` complet, ni `previous_response_id`, ni `conversation`, ni `stream_id`, et uniquement des outils exécutés par le client. Un tour chaîné dont ce proxy a déjà développé le `previous_response_id` à partir de son propre état de rejeu est admissible, car cet identifiant est retiré avant l'envoi. Quand une réinitialisation n'est pas remplacée, le journal du service en indique la raison : `ambiguous-no-policy`, `ambiguous-request-not-replayable` ou `ambiguous-allowance-spent`. `replacements` est le nombre d'envois de remplacement qu'UNE requête logique peut effectuer, toutes étapes et tous enfants de combo confondus (de 1 à 2, valeur par défaut : 1). Ce n'est ni un nombre de tentatives par étape ni un budget d'envoi : un remplacement doit toujours tenir dans l'allocation d'envois dont l'étape disposait déjà. Une requête qui a déjà émis une sortie ou un appel d'outil n'est jamais remplacée, quelle que soit cette valeur. L'inférence de remplacement peut tout de même être facturée si l'origine avait déjà démarré la première, d'où la désactivation par défaut. La voie générique de traduction prend en charge le remplacement après une rupture avant les en-têtes pour les envois initiaux et reconstruits, avec la même autorisation et le même budget d’envois. Les transports gérés par les adaptateurs et les erreurs des flux traduits après les en-têtes reçus en amont sont exclus. |
| `autoToolChoiceOnlyModels?` | `string[]` | Modèles dont `tool_choice` accepte uniquement `auto` ou `none` ; les choix forcés sont dévalorisés. |
| `preserveReasoningContentModels?` | `string[]` | Modèles nécessitant un assistant préalable `reasoning_content` dans l'historique des discussions. Les enregistrements depuis le tableau de bord conservent la liste enregistrée, y compris `[]`. `PATCH /api/providers?name=<provider>` accepte un tableau ou `null` pour l'effacer. Une sauvegarde qui déplace le fournisseur vers un autre adaptateur, une autre URL de base ou un autre mode d'authentification ne la conserve pas (voir la section ci-dessous). |
| `reasoningDetailsModels?` | `string[]` | Modèles dont le point de terminaison renvoie la réflexion sous forme de tableau structuré `reasoning_details` (MiniMax série M avec `reasoning_split`) ; les deltas de flux sont des instantanés cumulatifs comparés par préfixe, et la réflexion conservée est rejouée sous forme de tableau `reasoning_details` plutôt que de chaîne `reasoning_content`. |
| `requiresReasoningPlaceholderModels?` | `string[]` | Modèles dont le service en amont rejette une continuation tool_call dépourvue de `reasoning_content`, notamment en mode de réflexion DeepSeek ; un contenu de remplacement minimal est injecté en cas d'absence dans le cache de relecture. La valeur par défaut est `preserveReasoningContentModels` ; définissez `[]` pour désactiver ce comportement. Les enregistrements depuis le tableau de bord conservent la liste enregistrée, y compris `[]`. `PATCH /api/providers?name=<provider>` accepte un tableau ou `null` pour l'effacer. Une sauvegarde qui déplace le fournisseur vers un autre adaptateur, une autre URL de base ou un autre mode d'authentification ne la conserve pas (voir la section ci-dessous). |
| `thinkingToggleModels?` | `string[]` | Modèles de conversation qui utilisent `thinking.enabled` plutôt qu'une échelle d'effort. |
| `thinkingBudgetModels?` | `string[]` | Modèles de conversation utilisant l'entier `thinking_budget` ; l'effort correspond à une fraction du budget. |
| `noVisionModels?` | `string[]` | Modèles limités au texte, acheminés par le service auxiliaire de vision ; la correspondance tolère une balise Ollama `:size`. |
| `escapeBuiltinToolNames?` | `boolean` | Échapper aux noms d'outils intégrés pour les passerelles compatibles Anthropic et les restaurer lors des appels renvoyés. |
| `anthropicEofTolerance?` | `boolean` | Laissez une passerelle compatible Anthropic compléter un flux qui se termine avant `message_stop`, uniquement lorsque du texte visible ou une entrée complète d'outil d'objet JSON a été reçue. Désactivé par défaut. |
| `googleMode?` | `"ai-studio" \| "vertex" \| "cloud-code-assist"` | Mode Google transport/auth. Par défaut `ai-studio`. |
| `googleToolSchemaPolicy?` | `"compatible" \| "reject-lossy"` | Google uniquement. Une valeur absente ou `compatible` conserve le schéma compatible et la réparation 400 existante hors mode direct. `reject-lossy` refuse une perte initiale ou une comparaison bornée indéterminée avant l’envoi et bloque une réparation Vertex ou Cloud Code Assist qui ouvrirait des contraintes. AI Studio direct n’effectue jamais cette réparation. |
| `project?` | `string` | ID du projet Vertex ou Antigravity Cloud Code Assist. Lorsqu'il est défini, les clés API Vertex utilisent le point de terminaison du projet ; sinon elles utilisent le mode express, même si `GOOGLE_CLOUD_PROJECT` est défini. ADC se replie sur `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`. Avec `"auto"`, chaque clé API Vertex résout son propre projet (une résolution réussie est mise en cache par clé ; une clé dont la résolution échoue est de nouveau sondée lors d'une requête ultérieure), de sorte qu'un pool de clés peut couvrir plusieurs projets ; ADC refuse `"auto"`. |
| `location?` | `string` | Région Vertex. Les points de terminaison de projet avec clé API utilisent `global` par défaut et ignorent `GOOGLE_CLOUD_LOCATION` ; ADC exige ce champ ou le repli `GOOGLE_CLOUD_LOCATION`. |
| `mcpServers?` | `Record<string, CursorMcpServerConfig>` | Cursor uniquement : serveurs MCP sur entrée-sortie standard ou HTTP diffusé en continu. |
| `desktopExecutor?` | `DesktopExecutorConfig` | Cursor uniquement : commandes externes d'utilisation d'un ordinateur et d'enregistrement de l'écran. |
| `unsafeAllowNativeLocalExec?` | `boolean` | Ancien booléen de Cursor, équivalent à `nativeLocalExec: "on"` uniquement lorsque le champ plus récent n'est pas défini. |
| `nativeLocalExec?` | `"off" \| "codex-sandbox" \| "on"` | Politique d'exécution locale de Cursor. `off` est la valeur par défaut ; actuellement, `codex-sandbox` échoue de manière sûre comme `off`. |

Pour Responses natif, la même option couvre aussi une fin de flux normale après les seuls événements de cycle de vie. Les limites de requête autonome et de remplacement restent applicables. Les requêtes hors de ces limites ne sont pas inspectées et leur flux n'est jamais retenu. Un flux direct reçoit l'en-tête de réponse original dans les 200 millisecondes, même si l'amont est encore silencieux. Le remplacement n'apporte son propre statut et ses propres en-têtes que s'il est sélectionné avant le renvoi de cet en-tête : pour un flux direct, la réinitialisation ou la fin de flux doit survenir dans ces 200 millisecondes, et l'en-tête du remplacement doit arriver dans les 15 secondes suivant la réponse originale, ou dans le délai d'inactivité s'il est plus court. Les requêtes non diffusées collectées en JSON et les cibles de combo n'ont pas de fenêtre de 200 millisecondes et peuvent attendre aussi longtemps avant de choisir un en-tête, car leur client ne reçoit aucun en-tête avant la collecte ou la sélection de la réponse. Une fois l'en-tête renvoyé, ce que le remplacement doit respecter dépend de la fin du flux. Une erreur de lecture conserve le comportement existant de la voie de réinitialisation : le corps du remplacement est publié derrière l'en-tête d'origine comme auparavant. Une fin de flux propre après les seuls événements de cycle de vie est plus stricte, car elle provient d'une autre tentative répondant au même tour : le remplacement doit concorder avec l'en-tête engagé sur le statut, le texte de statut, le type de média content-type, `openai-model` et `x-codex-turn-state`. Les en-têtes volatils et de saut (`date`, identifiants de requête, `cf-ray`, `server-timing`, `x-ratelimit-*`, `openai-processing-ms`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`) n'ont pas à concorder, car le client détient déjà les valeurs de l'en-tête d'origine et une véritable origine les fait varier à chaque tentative. Une divergence conserve le flux original et son erreur. Les flux directs encore inspectés après ce point reçoivent un commentaire SSE keepalive avec l'en-tête, puis toutes les 15 secondes ; la vérification préalable du combo retient ces commentaires jusqu'à ce qu'elle sélectionne une réponse.

LM Studio instruction compatibility: `singleLeadingSystemMessage: true` overrides chronological Chat instruction placement by merging text-only system/developer messages into one leading system message. The LM Studio preset enables it by default; set it to `false` to disable merging.


La création et le remplacement d’un fournisseur (`POST /api/providers`) valident `responsesPath` et `chatCompletionsPath` avant de modifier la configuration en mémoire ou sur disque. `PATCH /api/providers?name=<provider>` fusionne le corps de la requête avec le fournisseur enregistré ; les mises à jour qui touchent des champs autres que `disabled` — à l’exception des mises à jour portant uniquement sur `requestPacing` — valident de la même manière les chemins du fournisseur fusionné avant l’enregistrement, et un chemin conservé invalide renvoie `400` sans modifier la configuration. Les mêmes règles de chemin s’appliquent au chargement d’un fichier de configuration.

Les fournisseurs à clé API peuvent détenir une clé littérale ou une référence à une variable d'environnement. Les fournisseurs OAuth utilisent le
magasin d'identifiants alimenté par `ocx login` ; le comportement de lancement de Claude Code avec abonnement est
configuré sous [`claudeCode.authMode`](/fr/reference/configuration/server/#claude-code-claudecode).

### Ce qu'une sauvegarde de fournisseur conserve

`POST /api/providers` avec le nom d'un fournisseur existant remplace la ligne enregistrée par une ligne construite à partir de la requête. Le formulaire d'ajout/modification du tableau de bord ne peut pas envoyer tous les champs ; la sauvegarde conserve donc certains champs enregistrés que la requête omet. Dix-neuf d'entre eux décrivent le comportement d'un amont précis : `preserveReasoningContentModels`, `preserveResponsesReasoningContent`, `requiresReasoningPlaceholderModels`, `foldDeveloperRoleToSystem`, `singleLeadingSystemMessage`, `omitImageDetail`, `terminalContinuationGuard`, `messagePhaseInference`, `reasoningWireFormat`, `omitReasoningEffortWithToolsModels`, `promoteAdditionalTools`, `retryOn429`, `transientRetryOn5xx`, `retryOnReset`, `unsupportedHostedTools`, `unsupportedHostedToolsWithClientTools`, `forwardAdvisorTool`, `videoApi`, `embeddingModels`.

| Sauvegarde | Les dix-neuf réglages | `apiKeyPool` enregistré |
| --- | --- | --- |
| Même destination, champ omis | Valeur enregistrée conservée, y compris un `[]` ou un `false` explicite | Conservé |
| Nouvelle destination, champ omis | Non conservée ; les valeurs par défaut du registre pour la nouvelle destination peuvent s'appliquer | Non conservé |
| Champ envoyé dans la requête | La valeur de la requête | La valeur de la requête |

La destination est l'adaptateur, l'URL de base (schéma et hôte comparés sans tenir compte de la casse, barres obliques finales ignorées) et, lorsque la requête en indique un, le mode d'authentification. Déplacer un fournisseur vers une autre destination abandonne les seize réglages, qui décrivent l'amont précédent, ainsi que le pool de clés, dont les clés ont été émises pour lui. Une sauvegarde ne fusionne jamais le reste de l'ancienne ligne dans la nouvelle.

`PATCH /api/providers?name=<provider>` ne modifie que les champs qu'il nomme et conserve tous les autres champs enregistrés, quelle que soit la destination. Il accepte les seize réglages ; `null` en efface un. Pour les deux listes de raisonnement, un tableau vide est enregistré comme refus explicite au lieu d'être supprimé.

## Sécurité des connexions sortantes de diagnostic des fournisseurs

Les tests de connexion du tableau de bord et la découverte dynamique des modèles utilisent un transport borné, limité aux requêtes GET. Sans
proxy sortant, opencodex résout le nom d'hôte une seule fois et se connecte exclusivement à l'adresse ainsi validée.
HTTPS conserve l'hôte d'origine, le SNI et la vérification du certificat ; la configuration du fournisseur ne peut pas désactiver
ces contrôles.

Ces opérations utilisent le [fetch sortant configuré du serveur](/fr/reference/configuration/server/). Un proxy SOCKS5 du serveur — défini avec `config.proxy` ou hérité d'un `ALL_PROXY` SOCKS5 — utilise le tunnel intégré d'OpenCodex lorsque la cible ne correspond pas à `NO_PROXY`. `HTTP_PROXY` et `HTTPS_PROXY` conservent le traitement HTTP(S) natif de Bun, tandis qu'un `ALL_PROXY` non SOCKS n'est pas une route du fetch HTTP natif. Les vérifications de l'URL et de l'adresse littérale sont toujours exécutées, mais le proxy sélectionné choisit la route finale, la réponse DNS et l'homologue ; opencodex ne peut donc ni épingler ni vérifier cet homologue. Il s'agit d'une limitation de sécurité explicite.

Les destinations privées ou locales nécessitent `allowPrivateNetwork: true` et, lorsqu'un proxy sortant est actif,
une entrée `NO_PROXY` correspondante. Le bouclage est ajouté automatiquement ; indiquez explicitement chaque hôte du réseau local, car
les entrées CIDR ne sont pas interprétées. Le mécanisme de correspondance prend en charge les hôtes exacts, les suffixes de domaine, les ports facultatifs,
les adresses IPv6 entre crochets et `*` ; par exemple, indiquez explicitement `192.168.1.50`. Les destinations de métadonnées et de liaison locale
restent bloquées. Les requêtes de diagnostic rejettent les redirections et signalent une cible dont les identifiants ont été retirés. L'examen des
redirections des requêtes ordinaires vers les fournisseurs reste distinct de cette protection de diagnostic.

Deux accommodements fake-IP DNS existent pour les utilisateurs de Clash / Surge / Mihomo, et tous deux ne s'appliquent qu'aux *réponses* DNS — une adresse littérale dans l'URL reste rejetée. La plage de benchmark IANA `198.18.0.0/15` (et ses écritures IPv6 IPv4-mapped) est acceptée dès qu'un proxy sortant s'applique à l'hôte. La plage IPv6 fake-IP par défaut de Mihomo `fdfe:dcba:9876::/48` est acceptée sous une condition plus stricte : la variable de proxy correspondant au schéma de l'URL (`HTTPS_PROXY` pour `https:`, `HTTP_PROXY` pour `http:`) ou un `ALL_PROXY` SOCKS5 doit être définie (un `ALL_PROXY` non SOCKS ne compte pas), l'hôte ne doit pas correspondre à `NO_PROXY`, et la requête est alors explicitement liée à ce proxy. Tout autre ULA, un préfixe adjacent ou une réponse fake-IP mélangée à une vraie réponse privée exige toujours `allowPrivateNetwork: true`. La validation à l'enregistrement du fournisseur n'applique jamais l'accommodement IPv6.

## Groupe de comptes Codex

Utilisez **Codex Auth** dans le tableau de bord pour ajouter des comptes au groupe et actualiser les quotas. `config.json` stocke les
métadonnées non secrètes ; les jetons d'accès et d'actualisation utilisent le magasin d'identifiants renforcé. Le routage du pool
distingue l'affectation des requêtes nouvelles ou non liées, la commutation proactive fondée sur l'utilisation et la récupération après incident. Une tâche liée
conserve normalement son affinité. Par défaut (`pool.cacheAffinity`), cette réaffectation attend que le compte lié soit épuisé ou ne puisse plus servir, et seulement vers un compte dont l'utilisation est strictement inférieure et qui dispose d'une véritable marge de quota. Définissez `pool.cacheAffinity: false` pour laisser `quota` la relier dès la requête suivante une fois le seuil franchi, toujours sous la même contrainte de destination. Un refus de quota 429/402, une pause, une invalidation des identifiants ou l'expiration du TTL libèrent encore la liaison immédiatement ; une série d'échecs transitoires (5xx et autres échecs hors quota) sert la requête sur un autre compte sans supprimer la liaison active.
Une requête non liée ne possède aucune liaison active à un compte . Les liaisons des requêtes avec un identifiant de session (y compris les tours habituels de Codex CLI et App et les sous-agents), ou des requêtes sans session ancrées sur leur parent immédiat, peuvent survivre à un redémarrage normal du proxy jusqu’à 24 heures d’inactivité, si l’enregistrement final de l’affinité à l’arrêt réussit. Les chaînes sans session plus profondes et les liaisons à la connexion principale de Codex App restent en mémoire uniquement et sont réattribuées après le redémarrage ; une expulsion, la suppression du compte, une reconnexion, un plantage ou une réinitialisation de l’affinité peuvent laisser une tâche non liée. Un 429 ou un 402 reçu avant le début de la diffusion déclenche une nouvelle tentative unique sur un
autre compte admissible au sein de la même requête, même lorsque la commutation proactive fondée sur l'utilisation est désactivée. Les changements de
compte préservent et relisent le contexte de la conversation, mais la réutilisation du cache d'invites du fournisseur entre plusieurs
comptes n'est pas garantie et le cache peut devoir être réchauffé.

Lors d'un **401/403**, la connexion de l'application efface l'affinité de ce compte, locale au processus, et impose une réauthentification.
Lors d'un **429**, opencodex respecte `Retry-After`, place le compte en temporisation, efface l'affinité et peut
réacheminer la requête vers un autre compte admissible du pool. Ces transitions après échec restent actives avec
`autoSwitchThreshold: 0` ; ce paramètre désactive uniquement la commutation proactive basée sur l’utilisation.

La suspension d'un compte préserve ses métadonnées de quota, mais l'exclut de la commutation, du basculement, des sondes de récupération
et de l'activation manuelle. Elle efface également les affinités de tâche de ce compte. Les requêtes en cours conservent
les identifiants capturés ; les tours ultérieurs sont réacheminés. Si tous les comptes sont suspendus, le routage du pool échoue
au lieu d'en choisir un silencieusement. **Suspendre les comptes épuisés** actualise les comptes admissibles dont les identifiants sont disponibles
et suspend uniquement ceux dont l'utilisation vient d'être confirmée à 100 % ; les actualisations inconnues ou échouées ne changent rien.

| Stratégie | Comportement |
| --- | --- |
| `quota` (par défaut) | S'il n'existe aucun compte actif, choisir le compte admissible le moins utilisé selon les fenêtres de 5 heures, d'une semaine et de 30 jours. Sinon, conserver un compte actif admissible sous `autoSwitchThreshold` ; une fois le seuil franchi, une requête non liée peut être déplacée vers un compte admissible moins utilisé. Les tâches liées conservent l'affinité de cache par défaut et restent jusqu'à ce que le compte soit épuisé (utilisation connue à 100 %) ou ne puisse plus servir (suspendu, inutilisable) ; un déplacement exige alors une véritable marge de quota et une utilisation strictement inférieure sur la destination. Définissez `pool.cacheAffinity: false` pour laisser la requête suivante d'une tâche liée bouger au seuil, toujours vers un compte admissible moins utilisé disposant d'une véritable marge de quota. `0` désactive cette réévaluation fondée sur l'utilisation, mais pas la récupération après incident. |
| `round-robin` | La rotation repose sur un compteur. Une nouvelle affectation ignore les comptes ayant atteint leur `autoSwitchThreshold` effectif (valeur du compte ou seuil global, évalué comme pour `quota`) tant qu'un compte admissible reste en dessous ; une utilisation inconnue ou un seuil de `0` compte comme inférieur. Si tous les comptes admissibles ont atteint leur seuil, la rotation les inclut tous. Une tâche liée conserve son compte au-delà du seuil et ne change que s'il ne peut plus servir (temporisation, refus de quota, basculement ou pause) ; l'enfant d'une conversation active commence sur le compte utilisé par son parent. Le filtre commun des niveaux de priorité évalue la marge de la même façon. Une sélection manuelle de l'opérateur prend le placement suivant dans chaque portée de quota, quelle que soit son utilisation ; une requête réussie sur ce compte dans cette portée consomme la sélection, puis les placements suivants y appliquent à nouveau le seuil. `accountPoolStickyLimit` (1–100) compte les affectations effectuées avec une même sélection, et non les réponses réussies en amont. |
| `fill-first` | Attribue les requêtes non liées au compte actif jusqu'à sa temporisation, sa réauthentification ou le seuil d'évacuation effectif de ce compte (valeur spécifique au compte ou seuil global) ; une utilisation inconnue n'impose pas de changement. Les tâches liées et saines conservent leur affinité. |

### `preserve-long-quota`

Pour les nouvelles affectations, les comptes admissibles disposant d'une marge de quota sont classés ainsi : quota court uniquement prouvé, hebdomadaire, mensuel, puis topologie inconnue. Dans chaque catégorie, le reset futur le plus proche de la fenêtre la plus longue est prioritaire ; le reset court départage ensuite les comptes seulement s'ils le déclarent tous, puis l'utilisation la plus faible tranche. Sans compte disposant d'une marge, la sélection revient à l'utilisation la plus faible.

La preuve « court uniquement » exige une réponse WHAM complète autorisant les requêtes, avec une fenêtre primaire mesurée explicitement courte, des fenêtres secondaire et tertiaire nulles et aucune limite supplémentaire ; des en-têtes partiels ne suffisent pas. Liée à l'identité des identifiants, elle reste en mémoire dans le processus, expire après six heures et exige une nouvelle observation complète après redémarrage. Une topologie WHAM contradictoire ou l'observation d'une fenêtre longue ou personnalisée la révoque ; l'actualisation du jeton pour la même identité la conserve.

Les règles d'admissibilité, de priorité, de seuil et de libération de l'affinité de cache restent applicables : ce classement ne suffit pas à déplacer une tâche liée saine. Les portées de quota indépendantes des modèles suivent l'ordre d'utilisation. C'est une heuristique, pas un optimiseur de capacité absolue.

La rotation ne protège pas contre l’application des règles par les fournisseurs ; l'utilisation de plusieurs comptes peut enfreindre les conditions du fournisseur.

### `anthropicAccountPool` (expérimental)

Cette option regroupe plusieurs comptes OAuth Anthropic déjà stockés dans `auth.json`. Elle est désactivée par
défaut et n'a pas encore été éprouvée en production. Les comptes d'une même organisation peuvent partager un quota, et la
rotation automatique peut déclencher des restrictions du fournisseur.

| Clé | Type | Par défaut | Description |
| --- | --- | --- | --- |
| `anthropicAccountPool.enabled?` | `boolean` | `false` | Active l'affinité de session persistante et la sélection des nouvelles sessions basée sur l'usage. **Le basculement sur 429 n'est pas contrôlé ici** : il s'active dès que deux comptes utilisables sont enregistrés, comme pour tout autre fournisseur multi-identifiants, et ne peut pas être désactivé. |
| `anthropicAccountPool.autoSwitchThreshold?` | `number` | `80` | Seuil d'utilisation effectif (surchargeable par compte) dans `quotaWindow`. En mode `quota`, lorsque le compte actif atteint son seuil pour une nouvelle session, choisit le compte dont l'utilisation connue en cache est la plus faible en privilégiant ceux sous leur propre seuil. En mode `round-robin`, le placement des nouvelles sessions non liées construit l'ensemble candidat par paliers — privilégiant les comptes qui passent à la fois le filtre de fenêtre 5 heures en `weekly` et le filtre d'épuisement de modèle, retombant sur les comptes disponibles par fenêtre si le filtre de modèle n'en laisse aucun, puis sur tous les comptes admissibles uniquement si le filtre de fenêtre n'en laisse aucun — avant d'ignorer dans cet ensemble les comptes à ou au-dessus de leur seuil effectif tant qu'au moins un dispose de marge (une utilisation inconnue et un seuil effectif de `0` comptent comme ayant de la marge) et de conserver cet ensemble sinon ; les sessions liées, les tours sans clé, les choix manuels et les basculements 429 ne changent pas. `autoSwitchThreshold: 0` désactive la commutation proactive selon l'utilisation et le filtrage par seuil de `round-robin` pour les comptes dont le seuil effectif vaut `0` (une surcharge positive par compte reste active ; en mode `weekly`, un `0` effectif contourne aussi l'exclusion d'épuisement sur 5 heures, tandis que le filtrage d'épuisement par modèle reste appliqué, et la sélection de remplacement `quota` ainsi que la reprise après un 429 admissible consultent toujours `quotaWindow`). |
| `anthropicAccountPool.strategy?` | `"quota" \| "round-robin" \| "fill-first"` | `"quota"` | Stratégie des nouvelles sessions. `quota` conserve le compte actif jusqu'à ce que son utilisation dans `quotaWindow` atteigne son `autoSwitchThreshold` effectif (80 par défaut) ou qu'il ne puisse plus servir, puis choisit le compte le moins utilisé en privilégiant ceux sous leur propre seuil ; une utilisation inconnue conserve le compte actif. `round-robin` alterne les nouvelles sessions non liées sur un ensemble candidat par paliers — privilégiant les comptes passant les filtres de fenêtre 5 heures en `weekly` et d'épuisement de modèle, retombant sur les comptes disponibles par fenêtre si le filtre de modèle n'en laisse aucun, puis sur tous les comptes admissibles uniquement si le filtre de fenêtre n'en laisse aucun — puis privilégie dans cet ensemble les comptes encore sous leur `autoSwitchThreshold` effectif dans `quotaWindow` (une utilisation inconnue et un seuil effectif de `0` comptent comme ayant de la marge) et conserve cet ensemble sinon ; les sessions liées, les tours sans clé, les choix manuels et les basculements 429 conservent leur comportement. `fill-first` évalue son seuil d'évacuation dans `quotaWindow`. |
| `anthropicAccountPool.quotaWindow?` | `"five-hour" \| "weekly" \| "max-utilization"` | `"five-hour"` | Barre d'utilisation signalée par le fournisseur, mise en cache et utilisée pour la sélection selon l'utilisation. `five-hour` conserve le comportement actuel. `weekly` utilise la barre hebdomadaire et ignore les comptes dont la barre sur 5 heures est épuisée tant qu'un autre compte admissible reste disponible, mais y revient si aucun autre ne reste. `max-utilization` utilise la valeur connue la plus élevée et peut donc employer la barre sur 5 heures avant que la barre hebdomadaire soit disponible ; si aucune n'est connue, le compte suit l'ordre des utilisations inconnues. Les utilisations connues précèdent les inconnues, mais si tous les comptes admissibles sont inconnus, la sélection en renvoie tout de même un dans leur ordre admissible. Après le départage documenté par la plus faible utilisation sur 5 heures, une égalité exacte conserve cet ordre. Une session saine avec affinité n'est pas rééquilibrée de manière proactive. Lorsque `quota` choisit un remplacement (nouvelle session dont le compte actif a atteint son seuil ou ne peut plus servir, ou reprise après un 429 admissible), il privilégie les candidats sous leur propre seuil et les classe avec cette fenêtre ; `fill-first` avance dans un ordre stable selon le seuil et les règles d'épuisement de cette fenêtre ; `round-robin` évalue la marge par rapport au `autoSwitchThreshold` effectif de chaque candidat dans cette fenêtre (ainsi que la règle d'épuisement sur 5 heures en mode `weekly`) lors du placement des nouvelles sessions non liées, tout en gardant l'ordre d'anneau simple pour les basculements 429. Le délai de récupération, les limites de basculement et l'éligibilité de réauthentification restent des états locaux distincts. Les barres hebdomadaires de chaque compte proviennent des sondages d'utilisation ou des en-têtes de réponse observés. |
| `anthropicAccountPool.stickyLimit?` | `number` | `1` | Liaisons de nouvelle session réussies conservées sur une sélection à tour de rôle. Portée 1–100. |

Seul un 429 confirmant le rejet d'un quota partagé de cinq heures ou hebdomadaire déclenche la temporisation et le basculement du compte. Une limitation temporaire suspend son admission en conservant l'affinité : au plus un bref nouvel essai sur le même compte et un détour vers un autre compte admissible par requête. Sans en-tête probant, un 429 permet un seul bref nouvel essai sur le même compte, sans refroidir le compte ni inventer Retry-After. Le comportement par défaut avec un seul compte reste identique. Un rejet propre à Fable laisse Sonnet admissible ; choix manuel et affinité vérifient aussi les quotas partagés et ceux de la famille demandée. Les observations passives de famille expirent après trente minutes ou à leur réinitialisation connue et sont revalidées par une seule requête à la fois. Les seuils restent des préférences souples avec le repli existant lorsque tous les candidats sont épuisés, sans plafond strict d'utilisation ou de facturation. L'affinité est locale au processus et de taille bornée. Les erreurs de renouvellement du jeton suivent les règles de réauthentification existantes. Un 403 confirmé lié à un abonnement ou à la facturation du compte permet un basculement avant la sortie, avec une temporisation selon `Retry-After` ou de dix minutes par défaut. Un refus d’autorisation ordinaire ne déclenche pas de basculement. Si tous les comptes admissibles sont en temporisation, les clients reçoivent un 429 accompagné de
`Retry-After` lorsqu'il est connu, et non une erreur d'authentification.

Lorsque chaque compte utilisable par la requête est retenu sur un quota épuisé (une fenêtre partagée de cinq heures ou hebdomadaire, ou la fenêtre hebdomadaire de la famille du modèle demandé), ce 429 est une limite d'usage et non une limite de débit : le corps Responses porte `error.type` et `error.code` `usage_limit_reached` et, si la réinitialisation amont de chaque compte retenu est connue, `resets_at` (secondes epoch de la plus proche). Codex s'arrête alors et indique quand réessayer au lieu de réessayer jusqu'à « exceeded retry limit ». Le dernier refus amont pour quota épuisé reçoit la même réponse quand aucun remplaçant ne reste. Si un compte retenu est seulement limité en débit, revalide une famille de modèles ou est refusé pour droits d'accès, la réponse reste `rate_limit_exceeded`, réessayable. Les cibles de combo gardent la forme de limite de débit pour passer à la cible suivante. `/v1/messages` natif garde le type `rate_limit_error` d'Anthropic, avec un message qui nomme la limite d'usage.

Une temporisation de quota se lève plus tôt dès qu'une lecture d'usage récente (page Fournisseurs du tableau de bord, ou `ocx account list anthropic --quota --refresh`) montre sous 100 % chaque fenêtre rejetée, qu'elle vienne de `Retry-After` ou d'une réinitialisation de fenêtre. Cela couvre une montée d'offre ou une fenêtre rouverte plus tôt. Une lecture antérieure au refus ne la lève jamais, et les temporisations 403 de droits d'accès attendent leur échéance.

:::caution[Expérimental]
Laissez cette option désactivée, sauf si vous comprenez les risques liés aux règles d'Anthropic concernant les comptes. En cas de doute,
préférez le changement manuel avec `ocx account use anthropic <id>`.
:::

### Anthropic · Pool 2 (`anthropic2`)

`anthropic2` (« Anthropic · Pool 2 ») est un second fournisseur OAuth Anthropic intégré, doté de son propre pool de comptes. Il utilise la même implémentation Anthropic que `anthropic` : même flux de connexion, même format de requête, mêmes Messages natifs et pont Responses, mêmes métadonnées de modèles. Seuls les comptes et le pool qui les entoure sont séparés. Le préfixe du modèle choisit le pool : `anthropic/claude-sonnet-5` utilise le pool principal et `anthropic2/claude-sonnet-5` le Pool 2.

Le Pool 2 reste inactif tant que vous ne l'ajoutez pas. Connectez-vous avec `ocx login anthropic2` ou ajoutez **Anthropic · Pool 2** dans la page Fournisseurs du tableau de bord. Une première connexion réussie crée `providers.anthropic2` avec le marqueur `"anthropicOAuthInstance": "anthropic2"`. Le Pool 2 ne devient jamais le fournisseur par défaut : les noms de modèles `claude-*` sans préfixe, le modèle par défaut et le transfert d'appelant de Claude Code continuent de se résoudre vers `anthropic`. Une entrée `anthropic2` non marquée que vous avez créée vous-même garde sa signification personnalisée ; la connexion refuse la collision de noms et ne réécrit ni l'entrée ni vos identifiants.

Le Pool 2 lit ses réglages de pool dans sa propre entrée de fournisseur. Les clés, valeurs par défaut et comportements sont ceux de `anthropicAccountPool` au niveau racine, décrit ci-dessus, et rien n'est hérité du pool principal. `providers.anthropic.anthropicAccountPool`, ou ce champ sur tout autre fournisseur, est rejeté.

```json
{
  "anthropicAccountPool": { "enabled": true, "strategy": "quota" },
  "providers": {
    "anthropic2": {
      "adapter": "anthropic",
      "authMode": "oauth",
      "baseUrl": "https://api.anthropic.com",
      "anthropicOAuthInstance": "anthropic2",
      "anthropicAccountPool": { "enabled": true, "strategy": "round-robin" }
    }
  }
}
```

Les deux pools sont isolés dans opencodex :

- **Identifiants :** les comptes du Pool 2 sont stockés sous leur propre clé `anthropic2` dans le magasin d'identifiants protégé. Une connexion dont le jeton ou le compte Anthropic vérifié est déjà stocké dans l'autre pool est rejetée.
- **Réglages et état d'exécution :** sélection, affinité de session, temporisations, pauses, routes de modèles et seuils par compte appartiennent à un seul pool. `fallback: true` sur une route n'élargit qu'au sein du même pool.
- **Quota et utilisation :** sondes d'utilisation, caches de quota et attribution de l'utilisation sont enregistrés par pool ; un même ID de compte présent dans les deux pools a donc deux enregistrements distincts.
- **Octrois de réinitialisation :** le Pool 2 tient son propre journal (`anthropic2-reset-grant-ledger.json`) à côté du journal inchangé du pool principal.
- **Reprise :** une requête directe `anthropic2/<model>` ne bascule jamais vers le pool principal, et une limite de débit ou un refus du Pool 2 ne met jamais en temporisation un compte du pool principal. Un combo explicite qui nomme les deux pools conserve les cibles déclarées.

Cette séparation est une frontière de routage interne à opencodex. Elle ne change ni la façon dont Anthropic traite vos comptes ni les risques liés aux règles de comptes décrits ci-dessus.

Les comptes du Pool 2 s'ajoutent uniquement par OAuth dans le navigateur. Contrairement à `anthropic`, le Pool 2 n'importe, n'adopte et ne réécrit jamais de jeton de la CLI Claude Code ; cette différence est voulue. Le Pool 2 démarre vide, et une requête Pool 2 sans compte Pool 2 utilisable échoue avec une erreur d'authentification au lieu d'emprunter un identifiant du pool principal ou de Claude Code.

Les commandes de compte et les API de gestion désignent le pool par son nom : `ocx account pool anthropic2 …`, `ocx account auto-switch anthropic2 …`, `ocx account routes anthropic2 …` et `ocx account anthropic-reset-grants --provider anthropic2`. Les points de terminaison des réglages de pool et des octrois de réinitialisation acceptent `provider: "anthropic2"` ; sans ce champ, le pool principal reste utilisé.

#### Choix du pool des assistants (`anthropicInstance`)

Les assistants de recherche web et de vision acceptent un champ facultatif `anthropicInstance`, dans les réglages globaux `webSearchSidecar` et `visionSidecar` ainsi que dans les surcharges Claude Code `claudeCode.webSearchSidecar` et `claudeCode.visionSidecar`. Le tableau de bord l'affiche sous forme de menu **Pool de comptes** lorsque le backend de l'assistant est Anthropic.

| Valeur | Comportement |
| --- | --- |
| non défini (par défaut) | Suit le pool de la requête en cours : une requête `anthropic2/<model>` utilise le Pool 2 et une requête `anthropic/<model>` le pool principal. Une requête d'un autre fournisseur conserve la découverte existante des assistants, qui ne choisit jamais le Pool 2. |
| `"anthropic"` | Toujours le pool principal. |
| `"anthropic2"` | Toujours le Pool 2. |

Le champ ne s'applique que si le backend de l'assistant se résout en Anthropic. Le définir avec un autre backend est une erreur de validation ; comme la recherche web utilise OpenAI par défaut, définissez aussi `"backend": "anthropic"`. Un modèle d'assistant qualifié par l'autre pool, par exemple `anthropic/claude-sonnet-5` avec `"anthropicInstance": "anthropic2"`, est également rejeté. Si le pool choisi n'a aucun compte utilisable, l'assistant échoue avant tout envoi ; il ne passe pas à l'autre pool. La requête principale se poursuit alors sans cet assistant. Un choix non défini est enregistré comme absent, jamais comme `"anthropic"`.

```json
{
  "webSearchSidecar": { "backend": "anthropic", "anthropicInstance": "anthropic2" }
}
```

:::caution[Retour à une version antérieure]
Les versions sans Pool 2 ne comprennent pas l'entrée `anthropic2`. Avant d'installer une version plus ancienne, arrêtez le proxy, sauvegardez `config.json` et `auth.json`, puis retirez `providers.anthropic2` de `config.json`. Le Pool 2 ne déplace ni ne réécrit jamais les identifiants du pool principal. Un retour en arrière sur place avec un Pool 2 actif n'est pas pris en charge.
:::

### `oauthAccountFailover`

Dans un pool OAuth générique, `providers.<name>.oauthAccountFailover.enabled` prime sur `oauthAccountFailover.enabled` (désactivé par défaut). La sélection proactive exige au moins deux comptes qui ne sont ni en pause ni en attente de réauthentification. `pool.kernel` est actif sauf si sa valeur est explicitement `false`.

Seule la sélection proactive avec le noyau actif et `strategy: "fill-first"` utilise `providers.<name>.oauthAccountFailover.autoSwitchThreshold` (entier de 0 à 100, 80 % par défaut). Dès que l’utilisation mesurée du compte actif atteint ce seuil, le pool peut choisir un autre compte admissible. Le seuil ne plafonne pas l’utilisation. Un `0` explicite désactive ce changement et une utilisation inconnue ne le déclenche pas. Le basculement après une erreur 429 reste indépendant de la préférence proactive et du seuil.

### Formes d'enregistrement gérées

Les entrées `apiKeys[]` contiennent les chaînes `id`, `name`, la valeur `key` générée et la date ISO `createdAt`.
Les entrées `codexAccounts[]` exigent `id`, `email` et `isMain` ; `plan`,
`chatgptAccountId` et le libellé confidentiel `logLabel` sont facultatifs. Ces enregistrements sont normalement gérés depuis le tableau de bord.

### `tokenGuardian` (`OcxTokenGuardianConfig`)

| Champ | Type | Par défaut | Signification |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Commutateur global d’actualisation proactive. |
| `tickSeconds?` | `number` | `21600` | Intervalle de balayage (6 heures, minimum 60 secondes). |
| `jitterSeconds?` | `number` | `300` | Délai aléatoire avant un balayage. |
| `concurrency?` | `number` | `3` | Actualisations simultanées maximales. |
| `leadSeconds?` | `number` | `900` | Délai d’actualisation supplémentaire au-delà d’un tick. |
| `failureBackoffBaseSeconds?` | `number` | `300` | Délai initial après un échec transitoire. |
| `failureBackoffMaxSeconds?` | `number` | `3600` | Plafond du délai d'attente et délai après un échec permanent. |
| `codexWarmupEnabled?` | `boolean` | `false` | Active la validation synthétique des comptes du pool Codex. |
| `codexWarmupMaxAgeSeconds?` | `number` | `691200` | Revalidez un compte après 8 jours. |
| `codexWarmupModel?` | `string` | `gpt-6-luna` | Modèle natif utilisé pour l'échauffement facultatif. |

## Points de terminaison du fournisseur fixes

Le routage résout le point de terminaison du fournisseur avant l'adaptateur. Pour la plupart des fournisseurs intégrés, le point de terminaison du registre
prime sur la valeur `baseUrl` configurée. Quatre types d'entrée conservent l'URL configurée :

- Fournisseurs compatibles : `ollama`, `vllm`, `lm-studio`, `omlx`, `rapid-mlx`, `litellm`, `qwen-cloud` et
  `alibaba-token-plan-intl` ;
- les modèles de registre renseignés par l'utilisateur, comme `azure-openai` et `cloudflare-ai-gateway` ;
- la promotion des préréglages fixes à clé API, qui préserve une ancienne destination personnalisée portant le même nom ;
- les fournisseurs absents du registre.

Les adaptateurs peuvent ensuite ajuster l'URL résolue. Kiro, par exemple, suit la région API des identifiants importés
pour construire l'adresse canonique `runtime.{region}.kiro.dev`. Consultez [Adaptateurs](/fr/reference/adapters/).

Lorsque le routage ignore `baseUrl`, opencodex consigne le point de terminaison du registre et uniquement l'origine configurée ;
un chemin configuré peut lui-même contenir un identifiant. Supprimez l'URL inutilisée ou choisissez l'entrée de fournisseur
correspondant à la région prévue. `alibaba-token-plan` est épinglé à Pékin, tandis que
`alibaba-token-plan-intl` couvre les paramètres internationaux.

Pour une passerelle `openai-responses` non conforme, la réparation se configure dans l'objet du fournisseur :

```json
{
  "providers": {
    "custom-gateway": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example/v1",
      "apiKey": "${GATEWAY_KEY}",
      "responsesItemIdRepair": {
        "reasoning": ["rs_0"],
        "message": ["msg_0"],
        "repairMissingTerminalIds": true
      }
    }
  }
}
```

Les listes de valeurs de remplacement utilisent des correspondances exactes. Laissez le champ non défini pour les fournisseurs Responses
ordinaires ou avec état afin que le transfert reste strictement identique, octet par octet.

## Fournisseur Cursor (`adapter: "cursor"`)

Le pont Cursor est expérimental. Après `ocx login cursor`, ajoutez ou modifiez `providers.cursor`.
L'échelle d'optimisation du routeur Cursor est exposée sous forme d'identifiants Codex distincts, car le sélecteur ne peut pas afficher
les paramètres de modèle propres à Cursor :

| Modèle Codex | Mode du routeur Cursor |
| --- | --- |
| `cursor/auto` | Valeur par défaut de l'équipe ou du compte |
| `cursor/auto-cost` | Coût |
| `cursor/auto-balance` | Solde |
| `cursor/auto-intelligence` | Intelligence |

Les variantes explicites envoient le modèle `default` de Cursor avec son paramètre `optimization`, ce qui préserve la
sélection à chaque requête. Elles restent disponibles lorsque la découverte en direct omet `default`.

### Vision

La vision native Cursor utilise `SelectedImage` (plafond JPEG souple + `blobIdWithData`) pour les modèles
qui voient les images nativement — Claude, Gemini, GPT, Kimi et Grok notamment — à partir des images
`data:` du tour actif uniquement. Les images des tours précédents rejouent comme marqueurs texte
`[image attached]` ; les images distantes ou indécodables deviennent des marqueurs d’omission.
Auto, la famille Composer et GLM (`glm-5.2`, `glm-5.3`) restent
sur la liste curatée `noVisionModels` et passent par le sidecar de description d'images.

Les outils locaux pilotés par le serveur Cursor sont désactivés par défaut. Codex continue d'utiliser ses propres outils tels que
`apply_patch` et `exec_command` avec sa propre politique d'approbation et de bac à sable :

- `"off"` (par défaut) rejette l'exécution des outils Cursor natifs `read`, `write`, `delete`, `ls`, `grep`, `shell` et
  `fetch`.
- `"on"` active une exécution locale de confiance et contourne les règles d'approbation et de bac à sable de Codex.
- `"codex-sandbox"` est conservé pour compatibilité, mais échoue de manière sûre comme `"off"` ; le texte de la requête
  ne constitue pas une attestation fiable d'exécution en bac à sable.

```json
{
  "providers": {
    "cursor": {
      "adapter": "cursor",
      "baseUrl": "https://api2.cursor.sh",
      "authMode": "oauth",
      "defaultModel": "auto",
      "nativeLocalExec": "off"
    }
  }
}
```

Définissez le champ dans `providers.cursor`, et non au premier niveau. Dans le tableau de bord, utilisez **Fournisseurs → Cursor
→ Modifier le JSON**, enregistrez, puis redémarrez. L'ancien réglage `unsafeAllowNativeLocalExec: true` équivaut à
`nativeLocalExec: "on"` uniquement lorsque `nativeLocalExec` n'est pas défini. MCP, l'enregistrement d'écran et le contrôle de l'ordinateur
sont contrôlés séparément par `mcpServers` et `desktopExecutor`.

Chaque `mcpServers.<name>` accepte soit `command` pour l'entrée-sortie standard, soit `url` pour HTTP diffusé en continu. Le premier mode
accepte aussi `args`, `env` et `cwd` ; HTTP accepte `headers`. Les deux prennent en charge `enabled` (`true` par défaut) et
`toolPrefix`. `desktopExecutor` accepte `computerUseCommand`, `recordScreenCommand`, `cwd`, `env`,
et `timeoutMs` (`30000` par défaut). Les commandes s'exécutent avec `sh -c`, lisent une requête JSON depuis l'entrée standard
et doivent écrire un résultat JSON sur la sortie standard.

:::caution[Sécurité]
La liaison à l'interface de bouclage par défaut accepte tout processus local sans authentification, y compris ceux d'autres utilisateurs sur un
hôte partagé. Laissez l'exécution locale désactivée, sauf si tous les appelants du plan de données sont fiables et si vous
acceptez le contournement des autorisations Codex et de la sémantique du bac à sable.
:::

## Grok 4.7 sur xAI

Grok 4.7 propose le mode Fast sur OAuth, avec `low` / `medium` / `high` / `xhigh` et une fenêtre de 500 000 jetons. Son [tarif xAI](https://docs.x.ai/developers/models/grok-4.7) standard par million de jetons est de 2,00 $ en entrée, 0,50 $ en entrée mise en cache et 6,00 $ en sortie ; à partir de 200 000 jetons de contexte, les tarifs sont de 4,00 $ / 1,00 $ / 12,00 $.

Sans configuration explicite de `fastWire` pour le fournisseur, une clé API opencodex limitée par `allowedModels` doit autoriser `xai/grok-4.7-build-fast` (ou son identifiant sans préfixe) pour les requêtes Fast via OAuth. Autoriser uniquement `xai/grok-4.7` ne donne pas accès à cette variante Fast. Une clé limitée au modèle Fast peut utiliser cette variante ; les requêtes ordinaires ou Fast désactivé exigent toujours `xai/grok-4.7`. Si un `fastWire` explicite est configuré, autorisez le modèle réellement envoyé : par exemple, un wire de type `service-tier` conserve `xai/grok-4.7` et exige la permission pour ce modèle. Les restrictions de fournisseur restent applicables.

## Routage des fournisseurs OpenRouter

OpenRouter peut servir un modèle au moyen de plusieurs fournisseurs d'inférence. `openRouterRouting` maintient les
requêtes chez les fournisseurs privilégiés ; `modelOpenRouterRouting` remplace ce réglage pour les identifiants de modèle exacts. Cette option
facilite l'affinité avec le cache rapide, car la prise en charge et la conservation du cache, les taux de réussite et les prix varient selon le
fournisseur d'inférence.

Les noms de fournisseurs sont les identifiants courts d'OpenRouter. Avec `allowFallbacks: false`, l'opération échoue de manière sûre ;
`true` autorise un autre fournisseur admissible après épuisement de la liste ordonnée. `only` est toujours une liste d'autorisation.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "openRouterRouting": {
        "order": ["deepseek"],
        "allowFallbacks": false
      },
      "modelOpenRouterRouting": {
        "anthropic/claude-sonnet-5": {
          "only": ["anthropic"],
          "allowFallbacks": false
        }
      }
    }
  }
}
```

Les clés de modèle sont les identifiants OpenRouter natifs exacts, sans le préfixe externe du fournisseur opencodex. La sélection de
`openrouter/anthropic-claude-sonnet-5` restaure l'identifiant natif `anthropic/claude-sonnet-5` avant d'appliquer
la règle du modèle.

## Routage des fournisseurs Vercel AI Gateway

Vercel AI Gateway peut router un modèle entre plusieurs fournisseurs d'inférence sous-jacents.
`vercelGatewayRouting` configure les préférences à l'échelle du fournisseur ; `modelVercelGatewayRouting` les remplace
pour les identifiants de modèle exacts. Lorsque les deux sont omis, `resolveVercelGatewayRouting()` renvoie `undefined`.
Les générateurs de requêtes Chat omettent alors le champ `provider`, et Vercel AI Gateway conserve son comportement de
routage dynamique par défaut.

- `order` : identifiants courts des fournisseurs en amont de Vercel AI Gateway, par ordre de priorité.
- `only` : liste d'autorisation explicite limitant les fournisseurs en amont de Vercel AI Gateway admissibles.
- `sort` : trie automatiquement les fournisseurs admissibles par `"cost"` (coût le plus faible), `"ttft"` (délai
  avant le premier jeton) ou `"tps"` (jetons par seconde).

```json
{
  "providers": {
    "vercel-ai-gateway": {
      "adapter": "openai-chat",
      "baseUrl": "https://ai-gateway.vercel.sh/v1",
      "apiKey": "${VERCEL_AI_GATEWAY_KEY}",
      "vercelGatewayRouting": {
        "sort": "ttft"
      },
      "modelVercelGatewayRouting": {
        "zai/glm-5.2": {
          "only": ["novita", "deepinfra"],
          "order": ["novita", "deepinfra"]
        }
      }
    }
  }
}
```

Les clés de modèle sont les sélecteurs de modèle publics de Vercel, sans le préfixe externe du fournisseur OpenCodex.
La sélection de `vercel-ai-gateway/zai-glm-5.2` restaure l'identifiant natif `zai/glm-5.2` avant d'appliquer la règle du
modèle. Le même mappage s'applique à un sélecteur natif `vercel/<model-id>` : utilisez le sélecteur encodé
`vercel-ai-gateway/vercel-<model-id>` dans OpenCodex et conservez `vercel/<model-id>` comme clé de modèle.

## Listes autorisées de modèles statiques

Avec `liveModels: false`, si `models` est vide ou absent, la liste initiale commence par le
`defaultModel` configuré, puis les identifiants de `retainModels`. Les doublons sont supprimés
en conservant leur première occurrence. Une liste `models` explicite non vide est au contraire
suivie de `retainModels`, sans ajout implicite d’un autre `defaultModel`. Ce dernier peut toujours
être inscrit explicitement dans `models` ou `retainModels`. Si aucun de ces champs ne fournit
d’identifiant, la liste initiale est vide. Cet ordre ne garantit pas l’ordre final du sélecteur.
`selectedModels`, `disabledModels` et la désactivation du fournisseur restent applicables.
`authMode: "forward"` conserve sa branche distincte et n’utilise pas cette liste statique routée.
Ces règles ne changent pas le repli en cas d’échec de la découverte en direct.

La découverte dynamique rejette plus de 4 Mio ou 2 000 lignes de modèle brutes avant leur mise en cache ;
les préréglages intégrés peuvent appliquer des limites inférieures et filtrer les lignes admissibles à la conversation. Les résultats trop volumineux ou mal formés
utilisent le catalogue obsolète ou configuré comme solution de repli. Un résultat valide ne contenant aucun modèle admissible fait autorité et n'est pas
silencieusement remplacé ou tronqué.

Utilisez `selectedModels` lorsque la découverte doit toujours s'exécuter mais que seuls les identifiants sélectionnés doivent apparaître dans Codex et
`/v1/models`. Le tableau de bord conserve la liste complète découverte pour les modifications ultérieures de la liste autorisée.

Les entrées de repli de l'aperçu GPT-5.6 utilisent le même mécanisme. Le préréglage à clé API OpenAI initialise les identifiants de base et Pro
avec un contexte de `1050000` et une entrée maximale de `922000` ; OpenRouter initialise `openai/gpt-5.6-sol`,
`openai/gpt-5.6-terra` et `openai/gpt-5.6-luna` avec le contexte `1050000`. Les fenêtres natives pool et direct suivent
la [politique des fournisseurs OpenAI réservés](/reference/configuration/providers/#reserved-openai-providers) ; le catalogue synchronisé annonce `max` tout en gardant `xhigh` distinct.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "liveModels": false,
      "models": ["deepseek/deepseek-v4-flash", "qwen/qwen3-coder-plus"]
    }
  }
}
```

## Éditeur de noms d'affichage des modèles

Dans le tableau de bord, **Models** permet d'enregistrer durablement des noms lisibles pour les modèles découverts. Développez le fournisseur,
repérez un modèle découvert et choisissez **Name**. La boîte de dialogue garde le sélecteur exact
`provider/model` visible pendant que vous enregistrez un libellé lisible. Choisissez **Reset name**
pour revenir aux métadonnées du fournisseur ou au sélecteur utilisé par défaut. **Name** ne change
que l'affichage ; le crayon distinct consacré à l'alias modifie l'alias court de routage et n'est
pas un éditeur de nom d'affichage. Les lignes OpenAI natives et celles des modèles personnalisés
conservent leurs commandes existantes.

Si la modification est enregistrée mais que l'actualisation échoue, la boîte de dialogue reflète
la valeur enregistrée et garde **Retry** disponible. Retry relance la convergence du catalogue
si le serveur a signalé son échec, ou recharge la liste si seule la requête de liste a échoué.
La reprise d'une réinitialisation conserve cette opération ; elle ne rétablit pas l'ancien nom.
Les requêtes ont un délai maximal de 60 secondes couvrant l'écriture et l'actualisation de la liste
qui suit. Un dépassement de délai n'annule pas une écriture : utilisez **Retry** pour vérifier
le nom actuel avant d'effectuer une autre modification.

## Exemple complet

```json
{
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward"
    },
    "anthropic": {
      "adapter": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "authMode": "oauth",
      "defaultModel": "claude-sonnet-4-6"
    },
    "ollama-cloud": {
      "baseUrl": "https://ollama.com/v1",
      "apiKey": "${OLLAMA_API_KEY}",
      "defaultModel": "glm-5.2",
      "noVisionModels": ["glm-5.2", "glm-5.3", "gpt-oss", "qwen3-coder", "deepseek-v4-flash"]
    }
  },
  "subagentModels": ["anthropic/claude-opus-5", "ollama-cloud/glm-5.2"],
  "disabledModels": [],
  "websockets": false,
  "webSearchSidecar": {
    "maxSearchesPerTurn": 3,
    "routedModelStallTimeoutMs": 200000,
    "timeoutMs": 60000
  },
  "visionSidecar": { "enabled": true }
}
```

### `anthropicAccountPool.routes`

Les routes `anthropicAccountPool.routes` associent un modèle à des identifiants de comptes OAuth Anthropic enregistrés. La première règle correspondante (`match`, glob sensible à la casse) limite la sélection initiale et les reprises 429 lorsque le pool est activé. `fallback: true` élargit la sélection seulement si aucun compte de la règle n’est éligible.


### `promptLengthPricing`

Le champ facultatif `promptLengthPricing` complète les quatre tarifs de base. `mode: "automatic"` (ou champ absent) conserve les règles de contexte du catalogue ; `mode: "flat"` les désactive. Avec `mode: "custom"`, `thresholdTokens` est un entier positif sûr, `comparison` vaut `"gt"` (>) ou `"gte"` (≥), et `rates` contient les quatre tarifs alternatifs absolus. Le seuil compte tous les jetons du prompt, y compris les lectures et écritures du cache, sans la sortie. Les tarifs sélectionnés couvrent toute la requête, sortie comprise, et remplacent la règle de contexte du catalogue des deux côtés du seuil. Les ajustements Fast/Priority s'appliquent une seule fois après la sélection des tarifs et suivent la relation Priority publiée dans le catalogue pour ce modèle ; l'estimation n'est indiquée comme borne inférieure que lorsque le catalogue déclare la relation `lower-bound` (actuellement xAI Grok) ; un modèle sans règle de catalogue applique le multiplicateur Priority une seule fois. Configurez ces options dans **Models → Price**. **Reset to automatic** supprime tous les tarifs et la règle personnalisés. Les anciennes configurations restent compatibles ; ces paramètres concernent les estimations affichées.


La protection du compte principal utilise deux seuils indépendants, court et long, de 98 % par défaut : des entiers de 80 à 100 avec `short <= long`. Chaque fenêtre peut bloquer seule. Après son réinitialisation connue, elle cesse de bloquer et demande une nouvelle lecture ; sans date connue, le blocage observé reste jusqu'à de nouvelles données. `use-remaining` pour `__main__` et les crédits disponibles autorisés après la limite contournent le verrou. La carte principale permet de déverrouiller temporairement une fenêtre pour l'utiliser jusqu'à 100 % ; utilisez aussi `PUT /api/settings` avec `codexMainAccountHardLockUnlock` ou `codexMainAccountHardLockResume`, ou `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short` (valeurs `short`, `long`, `both`, envoyées seules). Modifiez les seuils dans la carte ou avec `--main-account-hard-lock-short N` et `--main-account-hard-lock-long N`. Le déverrouillage prend fin à la réinitialisation de la fenêtre, au changement de connexion principale, à l'observation d'une autre réinitialisation ou au redémarrage d'OpenCodex ; sans date connue, il dure au plus une fenêtre. À 100 %, Codex Desktop désactive Envoyer pour tous les modèles. Les réglages invalides figurent dans les diagnostics de démarrage et `mainAccountHardLock.configIssues`.
