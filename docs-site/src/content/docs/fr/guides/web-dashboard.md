---
title: Tableau de bord web
description: L'interface graphique d'opencodex pour l'état du proxy, les fournisseurs, les modèles, les consignes de délégation, les groupes d'authentification, l'utilisation et les journaux.
---

opencodex fournit un tableau de bord web local — une application Vite/React située sous `gui/` — servi par
le proxy. C'est le moyen le plus direct de gérer les fournisseurs, les comptes Codex/ChatGPT, les modèles du
catalogue, les services auxiliaires, les réglages des sous-agents et le trafic des requêtes.

## Ouverture

```bash
ocx gui
```

Cette commande ouvre l’adresse du proxy actif dans votre navigateur : `http://127.0.0.1:<port>` par défaut,
ou `http://[::1]:<port>` pour une liaison à l’adresse de bouclage IPv6 littérale `::1`. Ces adresses conservent
l’origine configurée nécessaire à l’appairage local du navigateur. Lorsque l’ingress de gestion du hub est activé,
elle ouvre `http://127.0.0.1:<port de gestion>`. Le proxy démarre d’abord automatiquement si nécessaire.
En développement, vous pouvez lancer séparément le serveur de développement de
l'interface contre un proxy déjà actif :

```bash
ocx start
```

Laissez le proxy actif dans ce terminal. Dans un second terminal, lancez le serveur de développement du dashboard :

```bash
bun run dev:gui
```

## Connexion

Avec la liaison de bouclage par défaut (`localhost` / `127.0.0.1`), le tableau de bord ne demande jamais de
jeton : le proxy insère dans la page servie des sessions d'interface graphique de courte durée et les
renouvelle silencieusement à leur expiration ou au redémarrage du proxy. Seul un tableau de bord lié à un
nom d'hôte hors bouclage exige le jeton administrateur (`OPENCODEX_ADMIN_AUTH_TOKEN`, ou le fichier généré
automatiquement `~/.opencodex/admin-api-token`).

Lorsqu'un tableau de bord distant exige cet identifiant, il présente un formulaire de mot de passe standard,
ce qui permet au gestionnaire de mots de passe du navigateur de proposer son enregistrement et son
remplissage automatique. Le tableau de bord lui-même ne conserve le jeton qu'en mémoire et ne l'écrit ni
dans `localStorage` ni dans `sessionStorage` ; son enregistrement dépend entièrement du navigateur ou du
gestionnaire de mots de passe.

**Mémoriser cet appareil** est désactivé par défaut. Sur un tableau de bord HTTPS direct (ou en boucle locale), le serveur échange le jeton administrateur contre un cookie d’appareil HttpOnly, SameSite=Strict et une preuve distincte stockée dans le localStorage de ce site. Le cookie est Secure en HTTPS et limité à l’hôte. Ni le cookie ni la preuve ne sont le jeton administrateur, et aucun ne fonctionne seul. Les cookies sont partagés entre les ports d’un même nom d’hôte ; la preuve, limitée à l’origine, lie l’appareil mémorisé à l’origine de ce tableau de bord. Préférez tout de même un nom d’hôte dédié. Le jeton administrateur n’est jamais écrit dans localStorage ou sessionStorage. Si le stockage du navigateur est indisponible ou ne peut enregistrer la preuve, la mémorisation est signalée comme indisponible. Pour un tableau de bord autonome derrière un proxy inverse qui termine TLS, OpenCodex voit une requête HTTP simple et refuse donc la mémorisation pour cette adresse ; la fenêtre de connexion l’explique et désactive l’option, et la connexion sans mémorisation fonctionne toujours. Un écouteur de gestion Hub de confiance fait exception et peut toujours mémoriser les appareils. Exception : en mode autonome, le réglage `dashboardTrustedProxy` autorise la mémorisation à travers ce seul proxy (origine HTTPS exacte, adresses IP du proxy et en-têtes de confiance ; voir « Remember behind a reverse proxy » dans la version anglaise du guide).

Le fichier privé dashboard-sessions.json conserve les empreintes du cookie, de la preuve, du jeton administrateur et de l’identité du navigateur, l’origine du serveur et une expiration fixe de 30 jours. La relance de l’application Safari reprend une session courte tant que cet appareil reste autorisé. Les sessions mémorisées ne peuvent pas approuver les actions de consentement : étoile GitHub, consommation de crédits de réinitialisation, modification des couches de prompt, connexion Meta Muse, changements de compatibilité du bureau ou validation des quotas. Utilisez une nouvelle session locale ou appairée pour ces actions. Les boîtes de dialogue de réinitialisation désactivent l’utilisation et l’indiquent lorsque la connexion actuelle ne la permet pas. Un proxy autonome qui écoute sur toutes les interfaces (`0.0.0.0` ou `::`) n’ouvre pas cette session de lui-même. Ouvrez le tableau de bord à l’adresse `http://127.0.0.1:<port>`, via `ssh -L <port>:127.0.0.1:<port> <server>` s’il se trouve sur un autre ordinateur, exécutez `ocx gui pair --origin http://127.0.0.1:<port>` dans un terminal de cet ordinateur, puis saisissez le code dans la boîte de dialogue de réinitialisation. La session dure cinq minutes. OpenCodex refuse les connexions qui n’arrivent pas depuis l’adresse de bouclage, y compris celles d’un port de conteneur publié (utilisez le réseau de l’hôte) et d’un proxy inverse. Un proxy lié à une seule adresse autre que de bouclage ne peut émettre aucune des deux sessions : utilisez le [rôle hub](/fr/guides/remote-hub/) avec l’appairage HTTPS ou la connexion Tailscale. Sur une machine partagée, ne passez pas à une adresse de bouclage uniquement pour cela : les clés API du proxy n’y sont pas vérifiées, et tout utilisateur local pourrait utiliser le proxy. Les tableaux de bord relayés, inter-origines ou HTTP distant ne prennent pas en charge la mémorisation. L’expiration, un changement d’identité du navigateur ou la rotation du jeton suivie d’un redémarrage imposent une nouvelle connexion.

Une action **Oublier cet appareil** réussie, dans la barre latérale ou les actions mobiles, ainsi que la déconnexion réussie, révoque immédiatement l’enregistrement et toutes ses sessions et supprime la preuve du navigateur. Un échec de déconnexion conserve la preuve pour réessayer. Le serveur synchronise le contenu avant de publier le changement ; la persistance de l’entrée de répertoire après un plantage est assurée au mieux. Les anciennes clés de jeton mémorisé sont supprimées sans lecture ni migration. Réservez cette option aux appareils de confiance ; elle ne rétablit pas l’AutoFill de Safari.

## Barre de résumé des quotas

En haut de chaque page, sauf la page Sécurité au démarrage, une ligne indique le quota restant de
chaque fournisseur, par exemple `OpenAI 31 % restants` et `Claude 54 % restants`.
Elle lit les mêmes rapports de quotas que l'espace
fournisseur (`GET /api/provider-quotas`, toutes les 60 secondes tant que l'onglet est visible) et ne
force jamais d'actualisation en amont.

- Chaque étiquette affiche la fenêtre signalée prioritaire : d'abord hebdomadaire, puis mensuelle,
  puis 5 heures, puis une fenêtre nommée par le fournisseur ou des crédits prépayés.
- Lorsqu'il reste 10 % ou moins des crédits prépayés, l'étiquette affiche leur solde, sauf si
  la période habituelle est aussi au niveau critique. Dans ce cas, cette période reste prioritaire.
- L'étiquette passe à l'ambre lorsqu'il reste 30 % du quota et au rouge lorsqu'il en reste 10 %.
- Survolez une étiquette ou donnez-lui le focus au clavier pour voir toutes les fenêtres signalées
  avec l'heure de lecture et, si elle est indiquée, l'heure de réinitialisation. Sur un écran tactile, le premier
  appui affiche ces détails.
- Cliquez sur une étiquette (ou appuyez une seconde fois) pour ouvrir l'onglet Comptes de ce
  fournisseur dans Fournisseurs, où ses comptes ou clés API sont gérés.
- La barre reste toujours sur une seule ligne. Quand les étiquettes ne tiennent pas, faites-la
  défiler horizontalement ou utilisez les boutons « et » à chaque extrémité.
- Pour les réponses compatibles d’OpenAI, xAI, Groq, Anthropic ou Mistral reçues via le proxy
  avec une clé API, la barre regroupe les données par clé et par modèle. Elle affiche
  **quota restant / limite** ou la seule valeur connue avec son libellé, même si elle vaut zéro.
  Les fenêtres sans aucune de ces deux valeurs sont omises.
- Les fournisseurs sans rapport de quota ni valeur mesurée pour une clé API sont omis.
  La barre est masquée si aucun fournisseur ne dispose de ces données.
- Le bord droit indique quand le tableau de bord a lu les rapports pour la dernière fois. Il passe en
  ambre lorsque la dernière lecture a échoué et que la lecture précédente est encore affichée.

## Fonctions disponibles

| Zone | Fonction |
| --- | --- |
| **Résumé du tableau de bord** | Mode multi-agent, état en ligne, version, durée de fonctionnement, nombre de fournisseurs, total de jetons sur 30 jours, fournisseurs actifs et modèles natifs/routés disponibles. |
| **Délégation de sous-agent** | Choisissez un modèle natif ou routé et, facultativement, un effort de raisonnement partagés entre les consignes de délégation OpenCodex et l'option distincte de valeurs par défaut natives. Il ne s'agit pas d'un routeur par création de sous-agent côté proxy ; voir ci-dessous. |
| **Services auxiliaires** | Choisissez le modèle et l'effort de recherche web, ainsi que le modèle de description visuelle. Les modifications s'appliquent à la requête suivante. |
| **Maintenance** | Resynchronisez le catalogue de modèles Codex, examinez les avertissements de contournement par une configuration locale au projet, recherchez la dernière version stable ou préliminaire et lancez une mise à jour avec redémarrage facultatif du proxy. Dans le shell de bureau, son entrée de mise à jour ouvre la page de mise à jour native au lieu d’exécuter la mise à jour du paquet. |
| **Sécurité au démarrage** | Vérifiez si le routage Codex injecté résiste à un redémarrage, avec des états distincts pour le service et le lanceur intermédiaire, ainsi que les commandes de réparation exactes. |
| **Zone de notification Windows** | Installez au niveau de l'utilisateur un contrôleur lancé à la connexion pour démarrer, arrêter ou redémarrer le proxy en un clic, ouvrir le tableau de bord et consulter l'état. Ce contrôleur n'est pas un service de redémarrage du proxy. |
| **Démarrage automatique de Codex** | Autorisez un lanceur intermédiaire Codex déjà installé à exécuter `ocx ensure`. Ce commutateur n'installe ni lanceur ni service d'arrière-plan. |
| **Télémétrie** | Activez ou désactivez **Partager des statistiques d'utilisation anonymes** et consultez **Aperçu du JSON** dans **Détails du proxy** (`#proxy-telemetry`). Lors du premier lancement ou après une mise à jour sans décision enregistrée, la fenêtre de consentement n'enregistre un choix que lorsque vous cliquez sur **Continuer** (`PUT /api/telemetry`) ; la fermer n'enregistre rien. Voir [Télémétrie et confidentialité](/fr/guides/telemetry/). |
| **Fournisseurs** | Ajoutez, modifiez, activez, désactivez ou supprimez des fournisseurs, définissez le fournisseur par défaut parmi ceux activés et gérez, lorsqu'ils sont pris en charge, les groupes de comptes OAuth et de clés API. Si le fournisseur par défaut actuel est supprimé, le premier fournisseur activé restant prend sa place ; s'il n'en reste aucun, la suppression est refusée et le fournisseur par défaut actuel est conservé. Les réglages d'un fournisseur peuvent désactiver la découverte dynamique pour les points de terminaison dont le catalogue `/models` est absent, lent ou trop volumineux. Pour les groupes OAuth Claude (Anthropic), chaque compte connecté affiche ses propres barres de limites sur 5 heures et une semaine — l'utilisation est propre à chaque identifiant. En cas d'échec d'une sonde, les dernières barres connues sont conservées et marquées indisponibles jusqu'à la prochaine actualisation réussie. |
| **Ajouter un fournisseur** | Recherchez dans les préréglages du registre une connexion par compte, un service à clé API, un serveur local ou un point de terminaison personnalisé. |
| **Authentification Codex** | Ajoutez des comptes ChatGPT/Codex au groupe, sélectionnez le compte de la prochaine session, actualisez les quotas sur 5 h, une semaine et 30 jours, activez ou désactivez le changement automatique selon les quotas, réglez son seuil de 1 à 100 % et configurez le basculement en cas de défaillance transitoire. |
| **Sous-agents** | Mettez en avant jusqu'à 16 modèles natifs non qualifiés ou modèles routés avec espace de noms dans la liste des remplacements de `spawn_agent`. |
| **Modèles** | Activez ou désactivez les modèles GPT natifs et routés, définissez les listes d'autorisation et les plafonds de contexte des fournisseurs, choisissez v1/base/v2 et configurez la limite de fils v2. La page distingue le catalogue enregistré sur le hub, celui récupéré par ce client et son activation dans un client en cours d'exécution. L'horodatage de récupération ne prouve pas qu'il contient le dernier enregistrement du hub, et l'activation à l'exécution reste non vérifiée. Les fournisseurs configurés restent visibles sous forme de groupes sans modèle lorsque la découverte est désactivée ou ne renvoie aucune ligne. |
| **Journaux** | Actualisez automatiquement les requêtes récentes et consultez les jetons, l'effort demandé et, lorsqu'il est disponible, l'effort sortant effectif, le modèle résolu, le fournisseur, l'état, l'identifiant de requête, la durée et les détails de l'erreur. La vue détaillée inclut le champ exact de raisonnement transmis lorsque l'adaptateur en émet un. Filtrez par identifiant opaque de conversation ou de session — si le client en fournit un — afin d'obtenir le total des jetons et le coût estimé au tarif catalogue pour l'anneau de journaux actuellement chargé. |
| **Utilisation / Débogage** | Examinez la couverture et les tendances d'utilisation des jetons, ou activez à la demande les diagnostics de transport et d'extraction de l'utilisation propres aux fournisseurs. |
| **Stockage** | Consultez en lecture seule la répartition du disque de CODEX_HOME — sessions, archives, bases de données et pièces jointes. Pour le nettoyage facultatif des archives, prévisualisez les N % les plus anciennes, puis placez-les en quarantaine dans `CODEX_HOME/.trash` (par défaut) ou supprimez-les définitivement après avoir coché une case explicite. **La stratégie de nettoyage automatique** est facultative et **désactivée par défaut** (`storageCleanupPolicy.enabled`) ; configurez son seuil, sa cible, sa planification et son mode sur la page **Stockage**, ou lancez **Exécuter maintenant**. Les entrées mises en quarantaine peuvent être restaurées depuis cette page (JSONL et fils). Les sessions actives restent en lecture seule. Le nettoyage et la restauration sont refusés tant que Codex verrouille le fichier `state_*.sqlite` le plus récent ou actif. |
| **Arrêter** | Arrêtez proprement le proxy et le service d'arrière-plan installé, restaurez Codex natif et quittez (`POST /api/stop`). Sur Windows avec le backend Planificateur de tâches, le tableau de bord refuse et vous demande d'exécuter `ocx stop` : le wrapper peut relancer le proxy après la fin de la tâche, et seul un stop exécuté hors du proxy peut vérifier cette fenêtre de redémarrage avant de restaurer votre configuration client. Rien n'est modifié en cas de refus. |

Les vues Utilisation, Tableau de bord, Fournisseurs, Catalogue des fournisseurs et Clés API signalent les enregistrements exclus, même sans résultat lisible. Les décomptes, les dates et les classements reposent uniquement sur les lignes lisibles. L’enregistrement de l’ordre des modèles par utilisation est refusé si l’historique est incomplet : choisissez un autre ordre ou réparez l’historique avant de réessayer.

### Utilisation par application

La page Utilisation s’ouvre avec **Toutes les applications**, **Tous les appareils** et **30 jours** dans le périmètre d’accès actuel. Vous pouvez restreindre l’application, l’appareil ou la période pendant que la page reste ouverte ; la rouvrir rétablit ces valeurs par défaut.

Si le tableau de bord charge le nombre de requêtes par application, les filtres **Orca**, **GOAT** et **T3 Code** s’activent dès que le proxy confirme la prise en charge de chacun. Avec une ancienne version du proxy, certains filtres peuvent rester désactivés.

Avec toutes les applications sélectionnées, la section **Applications** apparaît après Modèles et Fournisseurs. Pour les appareils et la période choisis, elle indique la part du total des jetons, le nombre de jetons, le coût estimé au tarif catalogue de l’API, le nombre de requêtes et celui des requêtes dont l’utilisation a été mesurée, par application. Codex CLI, bureau et IDE sont regroupés sous Codex. Les requêtes identifiées par `orca_desktop` apparaissent séparément sous le nom **Orca** dans le filtre des applications, le tableau **Applications** et les journaux. Les anciennes entrées de la catégorie **Inconnu** conservent leur classement. Les anciens enregistrements sans attribution client sont **Non classés**, distincts de **Inconnu** et **Autre**. Sélectionner une seule application masque cette répartition. Un proxy qui ne fournit pas cette répartition l’affiche comme indisponible ; une répartition vide indique l’absence d’utilisation par application dans le rapport.

### Filtrer les requêtes

Le détail d’une requête privilégie la cause d’échec amont enregistrée plutôt qu’un message générique d’erreur du proxy. Le nombre d’envois physiques est toujours affiché lorsqu’il est valide ; une comptabilité absente ou invalide affiche **Unavailable**, et non zéro. **Retries** compte les envois après le premier uniquement lorsqu’une seule tentative entièrement réglée et cohérente est enregistrée. Les tentatives multiples, les comptabilités non résolues ou incohérentes et les normalisations avec perte omettent les retries au lieu d’en inventer. Une cause persistante inconnue revient au titre fondé sur le statut, sans attribution brute. **Upstream reason** affiche une condition fournisseur classée (par exemple limite de débit atteinte, quota ou crédits épuisés, fenêtre de contexte dépassée, emplacement non pris en charge, vérification du compte requise ou modèle indisponible), et **Failure detail** affiche un texte rédigé par le proxy, comme un délai d’inactivité ou une limite d’octets ; les nouvelles lignes ne conservent pas le texte d’erreur propre au fournisseur. D’anciens fichiers `usage.jsonl` peuvent encore le contenir, mais le tableau de bord l’écarte à la lecture.

Les journaux réunissent toutes les applications et affichent une pastille client contenant uniquement une icône sur chaque requête, à la place des onglets par application. Les clients reconnus utilisent leur logo SVG ; les clients inconnus ou autres utilisent une icône neutre en forme de point d’interrogation. Les noms des applications restent accessibles aux lecteurs d’écran, sans texte visible. L’absence d’attribution client n’implique ni Codex ni un échec de la requête. La pastille identifie l’application cliente indépendamment du fournisseur et du protocole ; ce n’est pas un filtre d’application.

Les filtres combinent requêtes interceptées, fournisseur, modèle exact, statut, période, vitesse et identifiant de conversation dans le journal chargé. Les choix incluent les tentatives de repli ; les modèles ignorent la casse et les espaces externes, sans correspondance partielle. Un choix disparu revient à Tous.

Les périodes de 15 minutes, une heure et un jour évoluent toutes les 30 secondes dans l’onglet Logs, même sans actualisation automatique. La vitesse mesure les jetons de sortie par seconde sur toute la durée : moins de 15, de 15 à moins de 50, ou au moins 50 ; les valeurs indisponibles sont exclues quand ce filtre est actif. Réussite : 2xx ; erreur : 4xx/5xx.

Le compteur compare les résultats au total chargé ; la réinitialisation restaure toutes les lignes. Aucun résultat diffère d’un journal vide. Aucun historique au-delà du journal chargé n’est interrogé.

### Liens directs vers une section

Il n'existe qu'une seule mise en page, donc aucun commutateur de disposition n'est à configurer. Les sections
du tableau de bord possèdent plutôt leur propre adresse : `#dashboard` ouvre **Vue d'ensemble**, tandis que
`#dashboard/providers` et `#dashboard/models` ouvrent les deux autres sections. Le rechargement, les favoris
et le bouton **Précédent** conservent la section affichée. L'adresse de **Fournisseurs** indique le fournisseur et l'onglet ouverts, par exemple
`#providers?provider=anthropic&tab=accounts`. Les onglets sont `overview`, `models`, `usage`, `accounts`, `settings`.
**Journaux** fonctionne de la même manière avec
`#logs` et `#logs/debug`. Un ancien favori `#providers/workspace` ouvre désormais `#providers`.

Les coûts affichés dans **Journaux** et **Utilisation** sont des équivalents au tarif catalogue de l'API,
calculés à partir des jetons signalés. Ils ne constituent ni des reçus de facturation ni la preuve d'une
dépense réelle ; un abonnement ou des crédits du fournisseur peuvent s'appliquer à la place.

## Visibilité des modèles

Les commutateurs de la page **Modèles** reflètent la visibilité Codex finale : un modèle routé est actif
uniquement si la liste d'autorisation de son fournisseur l'inclut — ou si aucune liste n'est définie — et
s'il n'est pas désactivé. Activer un modèle réconcilie atomiquement les deux filtres ; **Tout activer** efface
la liste d'autorisation du fournisseur afin que les modèles découverts ultérieurement soient eux aussi actifs.

L’onglet **Tous** (`#models/overall`) affiche dans une seule liste tous les modèles de tous les
fournisseurs, dans l’ordre du catalogue, avec un champ de recherche, un filtre **Tous** / **Activés** /
**Désactivés** et le même commutateur. Les deux onglets lisent le même état et partagent une file
d’enregistrement : un changement fait dans l’un apparaît aussitôt dans l’autre.

Attendez la confirmation avant de quitter **Modèles** ou de changer de serveur : les modifications
en file d’attente et non encore envoyées sont abandonnées au départ.

Si le tarif d’au moins un modèle du fournisseur est connu, **Gratuits uniquement** affiche les modèles dont les tarifs sont complets et tous nuls. OpenCodex examine ensemble `pricing`, `metadata.pricing` et `cost.text`. Tout tarif positif, y compris pour le cache, exclut le modèle. Les tarifs inconnus ou incomplets l’excluent aussi. Seul OpenCode Go peut être évalué sur la seule base de `cost.text`.

### Gérer les modèles dans l’espace fournisseur

L’onglet **Modèles** d’un fournisseur liste tous ses modèles, y compris ceux qui sont désactivés,
chacun avec le même commutateur que la page **Modèles** ; les deux pages lisent et écrivent le même
état. Un commutateur enregistre immédiatement. Tant que cet enregistrement et le rechargement qui
suit ne sont pas terminés, les autres commutateurs, **Ajouter** et **Supprimer** attendent : une
seule modification est en cours à la fois, et choisir un autre fournisseur ne l’annule pas. Quitter
la page **Fournisseurs** avant la fin peut en revanche annuler la requête ; le chargement suivant
indique si elle a été enregistrée.
Désactiver un modèle change uniquement la visibilité dans le catalogue, sans supprimer la définition
ni modifier la politique de routage direct. **Gérer la visibilité dans Modèles** ouvre la page
**Modèles**.

**Supprimer** retire la définition personnalisée stockée. Le modèle natif ou découvert sous-jacent
peut alors réapparaître ; le nombre de modèles peut donc rester identique.

**Ajouter** enregistre une définition personnalisée sans annuler une désactivation existante ni les
règles de sélection du fournisseur. Un modèle enregistré peut donc rester désactivé ; activez-le avec
son commutateur. Un enregistrement confirmé reste valable
même si l’actualisation du catalogue échoue : suivez le message d’actualisation au lieu d’ajouter
le modèle à nouveau. Si la modification n’est pas confirmée, actualisez l’état des modèles avant
de réessayer.

Le compteur du fournisseur indique le nombre d’entrées uniques non désactivées dans l’inventaire
courant renvoyé par le serveur, avant recherche ou limitation de l’affichage. Il ne mesure ni la
liste d’autorisation ni les résultats de découverte en direct et ne prouve pas l’origine d’une
entrée. Les badges de sélection et les informations de découverte restent distincts.

Ce compteur apparaît dans la liste des fournisseurs. L’en-tête de l’onglet **Modèles** du
fournisseur indique plutôt combien de modèles sont activés sur le total : le total compte chaque
entrée listée, y compris les modèles désactivés, et un modèle est activé selon la même règle que
sur la page **Modèles** : il n’est pas désactivé, et c’est un modèle natif, son fournisseur n’a pas
de liste d’autorisation, ou cette liste l’inclut.

## Sélecteur de délégation et routage des créations de sous-agents

Le sélecteur **Délégation de sous-agent** du tableau de bord enregistre `injectionModel` et, facultativement,
`injectionEffort`. L'option **Consignes multi-agents OpenCodex** contrôle indépendamment les instructions de
délégation qui emploient ces valeurs. Pendant les tours v2 admissibles, ces consignes indiquent à l'agent
parent le modèle exact et l'effort de raisonnement à transmettre à `spawn_agent` ; effacer le modèle efface
aussi l'effort enregistré.

Le commutateur **Utiliser comme valeurs par défaut des sous-agents Codex natifs**, désactivé par défaut,
applique la même sélection aux valeurs par défaut `[agents]` natives de Codex lors de la synchronisation ou du
redémarrage suivant, lorsque OpenCodex gère le routage Codex actif. Les configurations de fournisseurs externes
gérées par l'utilisateur restent intactes. Ces valeurs par défaut concernent les nouvelles tâches Codex et ne
provoquent pas à elles seules une délégation. Les valeurs `[agents]` existantes appartenant à l'utilisateur
sont préservées au lieu d'être remplacées et peuvent donc continuer à primer sur celles demandées.

:::caution
Aucun de ces contrôles n'est un routeur intermodèle de création de sous-agents côté proxy. Les consignes
OpenCodex demandent à Codex de transmettre les remplacements à `spawn_agent` ; les valeurs par défaut natives
`[agents]` ne s'appliquent que lorsque Codex crée une nouvelle tâche après leur synchronisation. Consultez
[Surface des sous-agents](/fr/guides/sub-agent-surface/) pour le comportement canonique v1/base/v2.
:::

## Sessions, clés et usage Remote Hub

Le plan de gestion du tableau de bord est séparé du trafic modèle direct client→hub. **Routage → Clés API** affiche les rotations en attente, montre le secret de remplacement une seule fois et exige une validation ou une annulation explicite. La déconnexion du navigateur n'invalide que la session courante. L'usage connecté vient du hub filtré par `apiKeyId`; l'usage déconnecté est local, sans réplication.

### Afficher une clé API enregistrée

L'affichage de la valeur complète d'une clé enregistrée exige une session du tableau de bord
créée par un appairage explicite ou une identité Tailscale de confiance. Une session locale
créée automatiquement peut lire la liste masquée, mais ne peut pas révéler les valeurs enregistrées.
Le jeton administrateur ne peut pas non plus appeler cette opération réservée aux sessions.
Utilisez le processus d'appairage Remote Hub existant ou une connexion Tailscale de confiance, si disponible.

Le formulaire d'appairage local est proposé uniquement sur un tableau de bord autonome de même origine,
ouvert en HTTP à l'adresse IP littérale `127.0.0.1` ou `[::1]`. L'origine doit correspondre à l'adresse
IP de bouclage configurée pour l'écoute du serveur, ou utiliser son port s'il écoute sur toutes les interfaces. Depuis `localhost` ou un alias, vérifiez cette adresse :
rouvrez `http://127.0.0.1:<port>` pour une écoute sur `127.0.0.1`, ou `http://[::1]:<port>` pour
une écoute sur `::1`, puis effectuez l'appairage. Un serveur dont le hostname est `localhost` n'a
aucune origine admissible pour l'appairage local. Le tableau de bord ne peut pas déduire l'adresse
d'écoute d'une URL avec un alias : il affiche donc le refus général sans suggérer une autre URL.

Après l'appairage, cliquez à nouveau sur la clé pour demander sa valeur. L'appairage seul ne révèle aucune clé.
Les valeurs affichées et l'état de copie sont effacés lorsque la session partagée est supprimée ou remplacée,
au début d'un appairage, en quittant ce panneau, en masquant l'onglet ou la fenêtre de l'application,
ou en changeant de serveur. Cela inclut les valeurs des clés créées ou remplacées, affichées une seule fois.
Si la session autorisée expire ou est révoquée, effectuez à nouveau l'appairage.

La garantie de remplacement lors d'une création de sous-agent s'applique au texte de consignes v2 **intégré**.
Un `injectionPrompt` personnalisé remplace entièrement ce texte et doit contenir les espaces réservés
`{{model}}` et `{{effort}}` — et facultativement `{{roster}}` — sans quoi ces valeurs n'apparaîtront pas dans
les consignes injectées.

Le sélecteur propose les modèles natifs et routés activés, ainsi que l'échelle globale d'effort de Codex.
L'API valide globalement l'effort choisi ; Codex continue de valider l'effort de création d'un sous-agent par
rapport à l'entrée cible du catalogue.

## Authentification Codex et groupes de comptes

La page **Authentification Codex** gère la route ChatGPT/Codex native.

Les barres de chaque compte indiquent le quota restant sur 5 heures et sur la semaine.
Après réinitialisation, la barre est pleine et indique `100 % restants`. Elle se raccourcit
à mesure que le quota diminue et se vide à `0 % restants`. L'heure de réinitialisation est
indiquée séparément. Les onglets **Vue d’ensemble** et **Utilisation** du fournisseur et la
barre de résumé des quotas affichent aussi le pourcentage restant.

Le mode Pool sélectionne parmi le compte Codex principal et les comptes ajoutés ; Direct utilise uniquement
la connexion du compte appelant/principal. Les requêtes en cours conservent les identifiants qu'elles ont
capturés. Une réauthentification 401/403 ou un temps de recharge 429 peut effacer l'affinité et faire passer
la route à un autre compte Pool admissible. Ce mécanisme est distinct d'`openai-apikey` et des autres fournisseurs.

- Choisir manuellement un compte s'applique immédiatement : un fil déjà associé y passe à sa prochaine requête, et seules les requêtes déjà en cours conservent le compte capturé. Le choix manuel est aussi épinglé : la fiche affiche le badge **ÉPINGLÉ**, et un ordre de sélection supérieur ne peut pas prendre la priorité sur ce compte avant son épuisement, la sélection d'un autre compte ou la modification de l'ordre de sélection de n'importe quel compte. Sélectionner à nouveau le badge demande de confirmer la libération de l'épingle : une fois confirmée, la sélection est effacée, les fils déjà associés conservent le compte capturé, et les requêtes nouvelles ou sans association repassent à l'ordre de sélection et aux seuils.
  Si le compte épinglé change pendant la confirmation, celle-ci ne peut pas libérer le nouveau compte épinglé. Après un refus ou un résultat incertain, la vue des comptes est actualisée ; vérifiez la sélection actuelle avant de confirmer à nouveau.
- Chaque fiche de compte possède un contrôle **Ordre de sélection** (**Premier**, **Plus tôt**, **Normal**, **Plus tard**, **Dernier**). Les ordres supérieurs sont utilisés en premier ; le pool ne descend à un ordre inférieur qu'une fois tous les comptes supérieurs épuisés ou indisponibles. Un changement d'ordre s'applique dès la prochaine requête sans association et ne déplace jamais un fil déjà associé. Le compte Codex Desktop principal est ordonné comme les autres : il peut être placé en **Dernier** et conservé comme réserve. Un ordre défini avec `ocx account priority` en dehors de ces cinq préréglages reste visible et sélectionnable sur la fiche.
- L'affinité des fils évite les changements à chaque requête. Avec `pool.cacheAffinity` activé (par défaut), un fil de longue durée n'est pas réassocié simplement parce que l'utilisation a atteint le seuil ; il reste jusqu'à ce que le compte soit épuisé ou ne puisse plus servir, puis seulement vers un compte dont l'utilisation est strictement inférieure et qui dispose d'une véritable marge de quota. Définissez le drapeau à `false` pour rétablir la réaffectation au seuil lorsqu'un compte admissible strictement moins utilisé existe.
- Les nouvelles sessions peuvent choisir le compte admissible le moins utilisé. Pour les forfaits payants, le score retient la fenêtre connue la plus sollicitée parmi 5 h, une semaine et 30 jours ; les forfaits Go/Free utilisent uniquement la fenêtre de 30 jours.
- Lorsque WHAM fournit `limit_window_seconds`, **Authentification Codex** classe une fenêtre principale d'au moins 28 jours comme une fenêtre de 30 jours au lieu de supposer que toute fenêtre principale est hebdomadaire. Les réponses sans durée conservent l'ancienne interprétation hebdomadaire.
- **Actualiser les quotas** relit immédiatement l'utilisation des comptes afin que le routage et les fiches utilisent les mêmes valeurs.
- Les journaux des requêtes du pool utilisent des libellés opaques comme `p3fa91c`, jamais les adresses courriel des comptes.
- Chaque fiche affiche aussi ce libellé stable de journal, le total de jetons observé sur 30 jours, un coût approximatif équivalent à l'API selon les tarifs d'affichage actuellement configurés et la proportion de tentatives dont l'utilisation a été mesurée. Les remplacements `modelCosts` actifs de l'utilisateur priment sur le catalogue vérifié fourni et les tarifs de secours ; l'utilisation historique est réestimée d'après les tarifs actifs au moment de la lecture du résumé. Ce coût sert au rapprochement et reste une estimation, pas une facture d'abonnement ChatGPT Plus/Pro. Les anciennes lignes `openai` non qualifiées antérieures à l'attribution explicite restent ambiguës au lieu d'être affectées au compte principal actuel.
- **Cibler un compte Codex précis depuis le sélecteur de modèles** est une option explicite. Lorsqu'elle est activée, les lignes GPT ordinaires prises en charge sont remplacées par une entrée par sélecteur public de compte. En choisir une verrouille cette conversation sur le compte associé : elle ne change pas de compte, ne se rabat pas et ne modifie pas le compte Pool actif. La connexion intégrée de Codex App possède son propre sélecteur ; les tables générées utilisent normalement `main`, avec un suffixe sans collision comme `main-2` si nécessaire. Les comptes ajoutés reçoivent des libellés stables qui préservent la confidentialité, et les libellés personnalisés existants sont conservés. Les conversations existantes et les sélections de modèles enregistrées continuent d'être routées. Désactiver le réglage masque les entrées générées sans supprimer les comptes, les sélecteurs ni les routes exactes. Les identifiants GPT non qualifiés continuent d'employer le comportement Pool ou Direct configuré.
- Les changements d'ajout, de suppression et de réglage des sélecteurs de compte sont enregistrés avant l'actualisation du catalogue de modèles. Si cette actualisation limitée dans le temps n'aboutit pas, le tableau de bord affiche un avis orange indiquant la réussite et la procédure de récupération ; exécutez `ocx sync` pour réessayer. Le changement de compte ou de réglage reste enregistré.

En mode Pool, la vue d'ensemble des **Fournisseurs** affiche une estimation pondérée de la capacité
restante du pool, le quota restant du compte actif et la prochaine récupération de capacité.
Cette estimation est purement indicative. Consultez
[Capacité du pool dans la vue d'ensemble des fournisseurs](/fr/guides/providers/#aperçu-de-la-capacité-du-pool-des-fournisseurs)
pour les champs affichés, la signification d'une couverture incomplète et la limite de cette information au routage.

## Comptes et limites · Multi-authentification

- **Autres limites de fournisseurs** affiche les limites, l’heure de réinitialisation et l’état de chaque compte d’un fournisseur qui en a plusieurs, comme Claude. Chaque compte est désigné par son alias ou, à défaut, par son adresse e-mail masquée. Sans adresse connue, un identifiant court s’affiche. **Ouvrir la gestion des comptes** ouvre l’onglet **Comptes** de ce fournisseur.
- Dans **Afficher plus d’actions**, activez **Utiliser le quota inclus restant** pour continuer à utiliser le compte au-delà du seuil de bascule. Les crédits payants gardent leurs réglages. Sur l’emplacement de connexion intégré de Codex Desktop, ce choix contourne aussi le verrou de quota principal, même après un changement de compte.
- Dans **Paramètres avancés**, **Préserver le quota du compte connecté** privilégie les autres comptes pour les nouvelles sessions. Les requêtes de secours ou ciblant un compte précis peuvent encore consommer ce quota. Les sessions existantes gardent leurs associations.
- Confirmez séparément **Libérer les liaisons existantes** pour libérer les associations et tout épinglage correspondant avant la prochaine requête. L’aperçu peut changer. Le serveur utilise le compte de bureau, les comptes liés et l’épinglage en vigueur à l’envoi. Désactiver le réglage ne les restaure pas.
- Les comptes Codex en pause du pool et les comptes Anthropic OAuth compatibles proposent **Reprendre si le compte est opérationnel**. En cas d’échec de la vérification d’utilisation, le tableau de bord explique pourquoi le compte reste en pause. Vous pouvez toujours choisir **Reprendre** manuellement.
- Ouvrez **Historique des quotas** dans **Afficher plus d’actions** pour un compte enregistré ou **Fenêtres du pool** sous le pool. Les relevés en cache sont chargés à l’ouverture sans consommer de quota. La comparaison des fenêtres de cinq heures ne planifie aucune activation.

## Mettre le dépôt en vedette relève de votre choix, pas de celui d'un agent

Le bouton étoile de la barre latérale — et la question unique posée par `ocx start` dans un terminal
interactif — utilise **votre propre connexion `gh`**. opencodex ne détient aucun jeton GitHub et apprend
uniquement votre réponse affirmative ou négative.

Comme cette action écrit dans votre compte GitHub, les appels pilotés par un agent sont refusés au lieu
d'être autorisés à répondre à votre place :

- `ocx start` et `ocx service install` **ignorent entièrement la question** lorsqu'ils sont pilotés par un agent ou un environnement CI (`CLAUDECODE`, `CODEX_THREAD_ID`, `CURSOR_TRACE_ID`, `CI` et équivalents). Le marqueur unique n'est pas écrit : la véritable question apparaîtra encore lors de votre prochaine exécution manuelle. L'agent reçoit l'instruction de vous la poser directement, sous la forme d'un choix clair **Oui/Non** exigeant votre réponse, et non d'une remarque discrète qu'il pourrait contourner. Si vous ne répondez pas, il doit vous la poser de nouveau plutôt que d'interpréter votre silence comme un refus.
- `POST /api/github/star` répond `403` avec `code: "agent_consent_required"` lorsque le proxy s'exécute dans une session d'agent et que la requête ne possède aucune session de navigateur du tableau de bord. Détenir le jeton administrateur ne vaut pas consentement : un agent sur votre machine peut lire ce fichier.
- Le bouton du tableau de bord continue de fonctionner normalement. Un véritable clic apporte la preuve d'une session de même origine ; il est donc reconnu comme provenant de vous, même si un agent a démarré le proxy.
- Un refus met fin à la demande. Rien n'est conservé et rien n'est ajouté à une invite de modèle pour vous inciter à accepter plus tard.

## Communication entre le tableau de bord et le proxy

L'interface graphique est un client léger de l'API JSON de gestion du proxy. Parmi les points de terminaison utiles :

| Point de terminaison | Fonction |
| --- | --- |
| `GET` / `PUT /api/settings` | Lire les réglages ou modifier le démarrage automatique de Codex, les paramètres de flux et de mémoire, ainsi que la visibilité du sélecteur ciblant les comptes. |
| `GET` / `POST /api/github/star` | Lire l'état de mise en vedette dérivé de `gh` ou mettre le dépôt en vedette. Le POST est refusé avec `403` et `agent_consent_required` pour les appels pilotés par un agent sans session de tableau de bord. |
| `GET /api/startup-health` | Lire, sans secrets, les diagnostics de routage, de service, de lanceur intermédiaire et de sécurité au redémarrage. |
| `POST /api/startup-action` | Installer le service d'arrière-plan ou le lanceur intermédiaire Codex au moyen d'actions fixes et autorisées. |
| `GET` / `POST /api/windows-tray` | Lire ou modifier l'installation de la zone de notification Windows et l'état du processus visible. POST accepte `install`, `start`, `stop` ou `uninstall`. |
| `POST /api/sync` | Reconstruire le catalogue de modèles partagé et rendre obsolète le cache de modèles Codex. |
| `GET /api/update/check` · `POST /api/update/run` · `GET /api/update/status` | Rechercher, exécuter et surveiller les tâches d'auto-mise à jour. Les PID des processus sont conservés pour qu'une tâche interrompue récupère automatiquement ; les anciennes tâches sans PID récupèrent après dix minutes. |
| `GET` / `PUT /api/sidecar-settings` | Lire ou définir les modèles des services auxiliaires de recherche et de vision. |
| `GET` / `PUT /api/injection-model` | Lire ou définir le choix partagé du modèle et de l'effort du sous-agent, ainsi que les commutateurs indépendants de consignes et de valeurs par défaut natives. |
| `GET` / `PUT /api/v2` | Lire ou définir le mode de surface, l'indicateur de fonctionnalité Codex et la limite de fils v2. |
| `GET /api/providers` · `POST /api/providers` · `PATCH /api/providers?name=...` · `DELETE /api/providers?name=...` | Répertorier, ajouter/remplacer, activer/désactiver, définir par défaut ou supprimer des fournisseurs. `PATCH` emploie seul `{ "setDefault": true }` sur un fournisseur activé ; `POST` peut inclure `setDefault` lors d'une création ou d'un remplacement, également sur un fournisseur activé uniquement. Supprimer le fournisseur par défaut actuel affecte le premier fournisseur activé restant, s'il en existe un ; sinon, l'API renvoie `409` avec `code: "last_provider"` et conserve le fournisseur par défaut actuel. |
| `GET /api/models` · `PUT /api/disabled-models` | Répertorier les lignes de modèles natifs/routés et mettre à jour l'ensemble partagé des modèles désactivés. |
| `GET /api/selected-models` · `PUT /api/model-visibility` | Lire les listes d'autorisation des fournisseurs et modifier atomiquement la visibilité finale d'un modèle ou d'un groupe de fournisseurs. |
| `GET /api/key-providers` · `GET /api/oauth/providers` | Lire les catalogues de fournisseurs à clé API et OAuth. |
| `POST /api/oauth/login` · `GET /api/oauth/status` | Démarrer le flux OAuth d'un fournisseur et interroger son état jusqu'à son achèvement. |
| `GET /api/codex-auth/accounts?refresh=1` | Répertorier le compte principal et les comptes du pool, forcer l'actualisation des quotas et signaler les états `hasCredential` du compte principal et `needsReauth` définitif. |
| `PUT /api/codex-auth/active` · `PUT /api/codex-auth/auto-switch` · `PUT /api/pool/settings` | Sélectionner le compte de la prochaine requête et configurer le routage du pool. |
| `GET /api/codex-auth/active` · `PUT /api/codex-auth/accounts/priority` | Lire le compte effectif — notamment `pinned` et le compte désigné par `pinnedAccountId` — et définir l'ordre de sélection d'un compte. |
| `POST /api/codex-auth/login` · `GET /api/codex-auth/login-status` | Ajouter un compte au groupe au moyen d’une connexion dans le navigateur. |
| `GET /api/logs?tail=50&limit=20&offset=0&provider=...&status=5xx` | Lire les métadonnées des requêtes récentes avec des filtres facultatifs de fin de journal, de fournisseur et d'état exact ou par classe. Avec `limit`/`offset`, la pagination remonte depuis la ligne la plus récente (`offset=0` renvoie la dernière page). Forme de la réponse : `{ timeZone, generatedAt, total, logs }`, où `total` est le nombre de lignes filtrées avant pagination. |
| `GET` / `PUT /api/subagent-models` | Lire ou définir les 16 modèles de remplacement `spawn_agent` mis en avant. |
| `POST /api/stop` | Arrêter le proxy et le service, restaurer Codex natif et quitter. Refusé avec `respawnable_service` sur le backend Planificateur de tâches Windows, et avec `service_state_unknown` lorsque cet état ne peut pas être lu ; rien n'est modifié dans les deux cas. |

:::tip
L'ajout d'**Ollama Cloud** ou d'un autre fournisseur doté d'un catalogue depuis le tableau de bord copie sa
classification texte/vision dans la configuration enregistrée du fournisseur. Le
[service auxiliaire de vision](/fr/guides/sidecars/) est ainsi correctement conditionné sans classification manuelle.
:::
