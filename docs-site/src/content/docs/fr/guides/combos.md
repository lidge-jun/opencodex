---
title: "Combos : basculement et équilibrage de charge"
description: Acheminez un modèle virtuel vers plusieurs fournisseurs pour un basculement ou un équilibrage de charge pondéré.
---

Un **combo** est un modèle virtuel placé devant une liste ordonnée de cibles fournisseur/modèle réelles. Le client
demande `combo/<id>` ; opencodex choisit une cible, réécrit la requête vers le sélecteur concret
`provider/model` et peut essayer une autre cible si la première rencontre un échec autorisant une nouvelle tentative.

Ceci est utile lorsque vous souhaitez :

- **Basculement :** privilégier un modèle tout en gardant des solutions de repli disponibles.
- **Équilibrage de charge :** répartir les requêtes réussies entre plusieurs modèles ou fournisseurs par lots pondérés.

Les combos interviennent en amont du routage normal des fournisseurs. Consultez d’abord [Routage des modèles](/fr/guides/model-routing/)
si vous ne connaissez pas encore les sélecteurs `provider/model`.

## Basculer quand le quota est épuisé

Dans **Modèles → Combinaisons**, choisissez **OpenAI en premier** ou **Claude en premier** lorsque
les quatre fournisseurs sont disponibles. Chaque modèle de configuration prépare l’abonnement
choisi et sa clé API, puis l’autre abonnement et sa clé API. Réordonnez les cibles avec leur
poignée ou les boutons fléchés. L’**Aperçu de la bascule** indique la première étape bloquée
et les cibles qui suivent. L’interrupteur des appels payants se trouve sous l’état de l’aperçu.
Il est désactivé par défaut dans les deux parcours. À la création, **Abonnements uniquement**
retire les deux cibles API. Sélectionnez `combo/openai-first` ou
`combo/claude-first` dans votre client pour utiliser la combinaison enregistrée.

Avant l’envoi d’une cible, la sélection du combo ignore aussi un fournisseur dont le pool de comptes a atteint son plafond d’utilisation configuré (`auto-switch`) : Codex Pool, pools OAuth Anthropic et pools OAuth génériques dont Google Antigravity. Chaque compte utilisable doit être mesuré à ou au-dessus de son propre seuil effectif (valeur par compte, sinon fournisseur/global) pour le modèle ou la famille de quota demandés ; l’utilisation inconnue et un seuil `0` comptent comme marge, et les comptes suspendus, en réauthentification ou omettant le modèle ne comptent pas. La cible est signalée `quota exhausted` sans enregistrer de refroidissement et redevient éligible quand sa mesure repasse sous le plafond ; un combo ordonné passe donc au fournisseur configuré suivant avant un refus `429` ou `402`. Configurez les plafonds avec `ocx account auto-switch <provider> threshold <n>` et les valeurs par compte avec `--account <id>`.

**Basculer uniquement si le quota est épuisé** (`quotaOnlyFallback`) suit l’ordre déclaré après
confirmation d’un quota ou d’un crédit épuisé. Quand la cible essayée échoue sur une limite temporaire, un
quota inconnu, une erreur d’authentification ou une requête incompatible, la chaîne s’arrête là. Une cible
sans relevé de quota est quand même essayée dans l’ordre déclaré. Les règles de bascule, la rotation des comptes, les limites d’envoi et l’autorisation des appels
payants continuent de s’appliquer. Une cible servie par plusieurs clés API bascule une fois que
chaque clé active signale un quota ou un crédit épuisé. La bascule par quota exige un consentement pour toute destination
hors abonnement reconnu ou route locale explicite en boucle locale. Les clés personnalisées, la
facturation inconnue et les redirections sont couvertes. Un appel refusé renvoie
`combo_metered_consent_required`. Si la cible retenue pour la conversation, celle de son dernier tour servi par la Combo, est
inconnue ou indisponible, la continuation d’un appel d’outil renvoie `409 combo_tool_target_unavailable`. Un plafond de sortie laisse le modèle
disponible au tour suivant.

**Garder le même modèle lors de la bascule** (`preserveFallbackModel`) exige le même identifiant de
modèle résolu entre deux cibles, même lorsque le fournisseur change. Un changement de modèle
renvoie `409 combo_model_change_refused`. Laissez cette option décochée
pour basculer entre familles de modèles.

```bash
ocx combo set openai-first --quota-only-fallback on
ocx combo set exact-model --preserve-fallback-model on
```

## Démarrage rapide en 60 secondes

Cet exemple crée `combo/main`, avec Anthropic en premier et OpenAI en second. Les deux fournisseurs doivent
déjà exister et être activés.

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

La stratégie par défaut est le basculement, donc une requête normale est envoyée à
`anthropic/claude-opus-4-8`. Si cette tentative rencontre un échec autorisant une nouvelle tentative, opencodex peut basculer vers
`openai/gpt-5.6-sol`.

Utilisez le modèle virtuel partout où vous fourniriez normalement un identifiant de modèle :

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

Confirmez la définition enregistrée :

```bash
ocx combo show main
```

:::tip
Commencez par le basculement avec des pondérations égales. Passez au round-robin uniquement si vous souhaitez réellement
répartir le trafic, et n’ajoutez des pondérations que si une distribution uniforme ne convient pas.
:::

## Comment fonctionnent les noms de combos

L'identifiant du combo dans `ocx combo set <id>` doit commencer par une lettre ou un chiffre. Il peut alors contenir
lettres, chiffres, `.`, `_` ou `-`, jusqu'à 64 caractères au total. Son identifiant de modèle canonique est toujours
`combo/<id>` ; par exemple, id `main` devient `combo/main`.

L'espace de noms `combo/` est réservé pendant la configuration des combos. Un fournisseur nommé `combo` ne peut pas
l'occuper, et un identifiant combo ne peut pas dupliquer un nom de fournisseur configuré.

Un alias facultatif donne au combo un nom de modèle public différent. Un pseudonyme :

- utilise les mêmes caractères qu'un identifiant ;
- peut être nu, comme `daily-fast`, ou contenir un `/`, comme `team/daily-fast` ;
- ne peut pas être `combo` ni commencer par `combo/` ;
- ne peut pas dupliquer un autre alias de combo ; et
- ne peut normalement pas être un simple nom de famille OpenAI natif commençant par `gpt-`, `o1-`, `o3-`, `o4-`,
  ou `codex-`. Le mode de compatibilité explicite du bureau ci-dessous est la seule exception.

Même lorsqu'un alias est défini, la forme canonique `combo/<id>` est toujours résolue. Exécutions de recherche canonique
avant la correspondance d'alias, donc un alias ne peut pas reprendre l'identifiant canonique d'un autre combo.

:::note
Les alias modifient le nom public demandé par les clients ; ils ne changent ni l’identifiant enregistré du combo ni les
sélecteurs concrets fournisseur/modèle qui le composent.
:::

## Cibles avec espace de noms de compte Codex

Le `provider` d’une cible peut nommer un sélecteur configuré dans `codexAccountNamespaces` au lieu d’une clé de fournisseur physique. OpenCodex le résout comme la route directe `<selector>/<model>` : la cible utilise le fournisseur canonique `openai` avec uniquement le compte Codex stocké associé et envoie l’identifiant de modèle natif nu en amont. Seuls les identifiants natifs nus de la famille OpenAI sont acceptés, et le fournisseur canonique `openai` doit être configuré et activé.

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

Deux sélecteurs peuvent viser le même modèle sur des comptes différents ; la validation des doublons distingue les liaisons différentes, tandis que les cibles répétées `provider/model` ordinaires restent des doublons. Un compte absent, supprimé, en pause, épuisé, en refroidissement, en réauthentification ou inutilisable est considéré comme indisponible et ne bascule que vers une autre cible du combo, jamais vers le compte par défaut ni un autre compte à l’intérieur de la même cible. Le compte résolu reste épinglé pendant l’envoi ; une modification du mappage s’applique à la requête suivante ; supprimer le sélecteur de la configuration enregistrée fait échouer la validation du combo et le chargeur l’écarte, comme pour tout fournisseur de cible non configuré. Les cibles de fournisseur physique restent inchangées.

## Compatibilité avec la liste d’autorisation native de Codex Desktop

Certaines versions de Codex Desktop appliquent une liste d’autorisation `available_models` réservée aux modèles natifs après que
le serveur d’application a déjà chargé `model_catalog_json`. Des identifiants routés normaux tels que
`Nova1/codex-gpt-5.6-sol` restent alors utilisables dans la CLI, mais sont absents du sélecteur Desktop. Il s’agit du
[bogue de Codex Desktop](https://github.com/openai/codex/issues/19694) en amont, suivi dans
[opencodex #241](https://github.com/lidge-jun/opencodex/issues/241).

Lorsque vous contrôlez une cible routée équivalente, un combo peut explicitement reprendre un identifiant natif :

```bash
ocx combo set nova-sol \
  --targets Nova1/codex/gpt-5.6-sol \
  --alias gpt-5.6-sol \
  --native-alias \
  --display-name 'Nova1 - codex-gpt-5.6-sol'
```

Ce mode est délibérément activation explicite et nécessite à la fois `--native-alias` et une étiquette d'affichage non vide.
L’alias doit correspondre à l’un des identifiants de modèle natifs pris en charge par cette version ; un simple préfixe de
famille native n’est pas accepté, car la suppression doit pouvoir restaurer des métadonnées faisant autorité.
Lorsque la réponse de découverte de la cible routée ne fournit qu’un identifiant de modèle, la ligne de compatibilité complète
les métadonnées manquantes de contexte, de modalité et de raisonnement à partir de l’identifiant natif remplacé. Les limites explicites
de la cible restent prioritaires : ce mécanisme de repli n’augmente jamais un plafond de contexte et ne remplace aucune capacité déclarée.
Cela modifie la priorité de routage exacte : les demandes de `gpt-5.6-sol` se résolvent en `combo/nova-sol` avant
la route canonique de la famille native OpenAI. Le catalogue contient une seule ligne non qualifiée portant le libellé
d’affichage configuré, et non deux lignes, native et combo. Seul l’identifiant non qualifié `gpt-5.6-sol` est intercepté.
Lignes qualifiées par le compte telles que `main/gpt-5.6-sol` et lignes qualifiées par le fournisseur telles que
`openai-apikey/gpt-5.6-sol` restent des itinéraires OpenAI distincts ; l'itinéraire clé API qualifié par le fournisseur
ne tombe jamais dans l'alias natif.

Les clés de visibilité restent sans ambiguïté :

- `combo/nova-sol` masque le combo de compatibilité de la découverte.
- L'entrée `gpt-5.6-sol` nue dans `disabledModels` continue de signifier la ligne OpenAI native dormante ;
  cela ne masque pas le combo qui détient actuellement cet identifiant public.
- Lorsqu'au moins un alias natif est configuré, les lignes natives nues désactivées sont omises du
  catalogue Codex effectif au lieu d’être conservées avec `visibility: "hide"`. La liste d’autorisation de
  Desktop ne peut donc pas faire réapparaître des lignes qui devraient rester masquées. La page **Modèles**
  continue d’afficher les commutateurs natifs non masqués ; réactiver l’un d’eux restaure ses métadonnées
  natives préservées ou actuelles.

:::caution
Un alias natif reprend intentionnellement un identifiant de modèle propriétaire. Utilisez-le uniquement lorsque la cible
est opérationnellement équivalente et étiquetez honnêtement la ligne du sélecteur. La suppression du combo restaure
le routage natif et l’identité du catalogue lors de la prochaine synchronisation.
:::

## Choisissez une stratégie

### Basculement : commande principale et sauvegardes

`failover` sélectionne la première cible éligible dans l’ordre de configuration. Une cible est éligible lorsque son
fournisseur existe, est activé, n’est pas en période de refroidissement et peut gérer toute contrainte particulière de la demande.
Les poids et `stickyLimit` n’affectent pas cette stratégie.

Compte tenu de cet ordre :

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

chaque requête commence par Anthropic. Un échec d’Anthropic autorisant une nouvelle tentative fait basculer la requête vers OpenAI ; un
échec similaire d’OpenAI peut la faire basculer vers Google. Une erreur terminale interrompt immédiatement le traitement au lieu de
essayer les cibles restantes.

Une réponse HTTP 400 d'un fournisseur peut toujours être spécifique à une cible. L'enveloppe opaque de fournisseur d'OpenRouter (`Provider returned error` avec un `code: 400` numérique, aucun `type`, et `metadata.raw: "ERROR"`) est traitée comme locale à la cible et permet au combo d'essayer la cible suivante sans placer la cible défaillante en période de refroidissement. Les 400 typés sans code, les erreurs connues de schéma `response_format` malformé et une enveloppe dont la racine énonce son propre code terminal restent terminales ; une racine qui énonce son propre signal de rebond (`model_not_found`, `insufficient_quota`, `usage_limit_exceeded`, `free_rate_limited`, `input_admission_refused` ou `unsupported_input_modality`) n'ajoute aucun nouveau verdict, et un code vide est traité comme une absence de code. Les incompatibilités de cibles reconnues décrites plus loin dans ce guide continuent d'avancer.

### Round-robin : lots pondérés lisses

`round-robin` utilise un round-robin pondéré en douceur. Un poids cible plus grand donne à cet objectif un plus grand
partager au fil du temps sans envoyer la totalité de sa part en un seul long bloc. `stickyLimit` contrôle combien
les demandes réussies restent sur la cible sélectionnée avant la prochaine sélection pondérée.

Créez un combo 2:1 avec des lots de deux requêtes réussies :

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

Appelant les cibles **A** (poids 2) et **B** (poids 1), les six premières sélections pondérées sont
`A, B, A, A, B, A`. Parce que `stickyLimit` est 2,, chaque sélection reste active pendant deux
demandes :

| Demande réussie | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Cible | A | A | B | B | A | A | A | A | B | B | A | A |

À long terme, la répartition reste de 2:1. Un échec autorisant une nouvelle tentative met fin au lot persistant en cours et place la cible en période de refroidissement.
cible et sélectionne une autre cible éligible pour la même demande.

:::caution
Les poids sont relatifs et non en pourcentage. Les poids `2,1` et `200,100` expriment le même rapport. Préférer
petites valeurs qui communiquent l’intention.
:::

### `random` : tirage pondéré à chaque requête

`random` tire une cible éligible par requête, avec une probabilité proportionnelle à `weight`. Chaque requête
constitue un tirage indépendant, de sorte que le trafic se répartit entre les cibles sans le schéma déterministe ni
la persistance de `round-robin`. `stickyLimit` n’affecte pas cette stratégie.

### `least-used` : privilégier la cible ayant le moins de réussites

`least-used` achemine chaque requête vers la cible éligible pour laquelle ce processus opencodex a enregistré le moins
de requêtes réussies. Les compteurs repartent de zéro au redémarrage et, en cas d’égalité, l’ordre de configuration est
conservé. `weight` et `stickyLimit` n’affectent pas cette stratégie.

### `reset-window` : suivre la réinitialisation de quota la plus proche

`reset-window` achemine chaque requête vers la cible éligible dont l’instantané mis en cache du quota du fournisseur
indique la réinitialisation de fenêtre à venir la plus proche (cinq heures, hebdomadaire, mensuelle ou personnalisée).
Le fournisseur dont le quota se renouvelle en premier est ainsi sollicité. Les cibles dépourvues de données de quota
récentes et les égalités conservent l’ordre de configuration. `weight` et `stickyLimit` n’affectent pas cette stratégie.

Ce classement et l’exclusion des fournisseurs avant l’envoi exigent des limites récentes d’inférence de modèles applicables dans leur ensemble à l’unique clé API actuelle. Les résumés OAuth ou du compte courant, les routes transmettant les identifiants de l’appelant, les configurations à plusieurs clés et les instantanés dont les identifiants ou la destination ont changé servent uniquement à l’affichage pour cette décision préalable. Il en va de même lorsque les en-têtes `Authorization`, `x-api-key` ou `x-goog-api-key` remplacent les identifiants ; les fenêtres réservées à la recherche ou à MCP sont exclues. Si aucune cible admissible n’a de réinitialisation applicable, l’ordre de configuration prévaut. La sélection des comptes et les nouvelles tentatives appliquent toujours leurs limites habituelles.

## Que se passe-t-il lorsqu'une cible échoue

Les échecs d’un combo se répartissent entre ceux qui entraînent un **basculement** et les échecs **terminaux**.

| Résultat | Comportement |
| --- | --- |
| HTTP 401, 403, 404, 408, 429, ou n'importe quel 5xx | Refroidissez la cible et passez à la prochaine cible éligible. |
| Erreur classée comme erreur d’authentification, d’abonnement, de quota, de limitation de débit, de surcharge ou de serveur en amont | Place la cible en période de refroidissement et bascule, même si le statut seul ne suffit pas. |
| Annulation client (499), `origin_rejected`, refus de cyber-politique ou autre demande invalide | Arrêtez et renvoyez l'erreur ; une autre cible ne rendrait pas la demande valide. |
| Dépassement de contexte confirmé avant la sortie, y compris HTTP 400 | Essaie la prochaine cible admissible non tentée sans refroidissement ; à épuisement, renvoie la première erreur de contexte HTTP 400 confirmée (un refus de contexte avec un autre statut fait aussi passer à la cible suivante, sans être conservé). |
| Rejet structuré de `user`, valeur non prise en charge pour `reasoning.effort`/`reasoning_effort`, rejet d'entrée d'image propre à un modèle (`param: input`), ou refus d'un média d'entrée que la route ne peut pas lire (`unsupported_input_modality`) | En cas de refus d'effort, tente le niveau publié immédiatement inférieur sur la même cible tant que le budget d'envoi le permet ; si aucun niveau ne fonctionne, bascule avant l'engagement de sortie sans refroidissement si le refus correspond à une enveloppe de compatibilité reconnue, sinon reste terminal. Les autres incompatibilités répertoriées basculent sans refroidissement ; voir Compatibilité des paramètres facultatifs ci-dessous. |
| Premier appel d'outil d'un tour Responses exécuté par un adaptateur interne (`runTurn`) que la requête courante n'a pas déclaré, avant toute sortie et tout effet de bord non rejouable | Met la cible en refroidissement et bascule avec le même catalogue d'outils. Après une sortie visible ou un effet de bord non rejouable, le refus est définitif. Les requêtes Chat Completions et Anthropic Messages ne changent pas. |
| Toute autre erreur non classifiée | Arrêtez et renvoyez l'erreur. |

Une cible sautée utilise par défaut un temps de recharge en amont : 5 secondes pour les codes de limitation de débit `1302`/`1305`, 10 minutes pour une fenêtre d’utilisation épuisée (quel que soit le statut HTTP, y compris 502) ou pour un échec d’identifiants ou de facturation, et 60 secondes dans les autres cas. Si la réponse en amont inclut une
valeur `Retry-After` valide, opencodex l’utilise à la place ; les en-têtes de réinitialisation Codex viennent ensuite, puis le `cooldownMs` configuré. Les secondes numériques et les valeurs de date HTTP sont
acceptées, et un délai explicite `Retry-After` est plafonné à 24 heures ; les autres temps de recharge restent plafonnés à 10 minutes.

La requête actuelle ne réessaye jamais la même cible tentée. Les demandes ultérieures l'ignorent jusqu'à ce qu'il soit
le temps de recharge expire. Si aucune cible n’a été tentée et qu’aucune n’est éligible, le proxy renvoie HTTP 503 avec
`error.code = "combo_unavailable"`.

Après un refus de contexte HTTP 400 confirmé, l’épuisement des cibles ou du budget d’envoi renvoie
le premier refus sous `context_length_exceeded`, avant toute erreur ultérieure réessayable, même de quota.
Cela inclut les cibles restantes incompatibles avec la relecture du raisonnement ou sans consentement
de dépense. L’annulation, un refus fatal ultérieur ou un refus explicite de la politique de repli reste
prioritaire ; aucune cible facturée sans consentement ne reçoit la requête.

:::note
Le basculement est intentionnellement limité. Il facilite la disponibilité, l'authentification et l'authentification spécifiques à la cible.
échecs de quota et de surcharge ; il ne cache pas les erreurs des appelants ni les refus de politique.
Sur une requête Responses hors combo, un 403 de politique xAI de la liste autorisée est réécrit en HTTP 200 `incomplete/content_filter` avant que Codex ne le relance comme un échec de transport ; voir [xAI policy refusals](/fr/reference/proxy-formats/#xai-policy-refusals). Les sauts de combo classent toujours le HTTP 403 d'origine comme un saut.
:::

## Effort de raisonnement par défaut

`defaultEffort` complète un `reasoning.effort` absent si le combo possède une valeur par défaut non nulle et si la liste des niveaux acceptés par la cible est connue et non vide. La valeur configurée est conservée si elle est acceptée ; sinon, le niveau accepté le plus élevé ne la dépassant pas est choisi, ou le niveau le plus bas si aucun n’est inférieur. Une liste inconnue ou vide n’ajoute aucune valeur par défaut.

Cette étape conserve un effort existant et les autres champs reasoning. La normalisation des capacités ci-dessous peut supprimer séparément les paramètres effort/thinking non acceptés. Valeurs possibles : `low`, `medium`, `high`, `xhigh`, `max`, `ultra` ; l’absence du champ ou `null` désactive l’ajout.


## Capacités reasoning mixtes

`reasoningEffortMode` vaut `"strict"` par défaut : le catalogue publie l’intersection des listes effort de toutes les cibles, y compris les listes explicitement vides. `"adaptive"` exclut ces listes vides pour conserver le sélecteur dans un combo mixte. Une liste inconnue ne limite l’intersection dans aucun des deux modes.

À l’envoi, une liste explicitement vide supprime les paramètres effort et thinking dans les deux modes ; une liste inconnue les supprime uniquement en adaptive. `reasoning.summary` et les autres champs hors effort sont conservés. La résolution des cibles connues non vides reste inchangée. Les cibles inconnues en strict et les déclarations inconnues du native Chat ordinaire conservent les paramètres de l’appelant. L’ajout d’une valeur par défaut ne remplace pas un effort existant, mais cette normalisation peut supprimer les paramètres non pris en charge.

## Capacité d’entrée d’images / multimodale

Par défaut, une combinaison publie l’**intersection** des modalités d’entrée de ses cibles : les images ne
sont activées que lorsque toutes les cibles les annoncent. Définissez `imageInput: "disabled"` pour forcer
le texte seul même si toutes les cibles prennent en charge les images. Le catalogue retire alors `image`
de `inputModalities`, et les requêtes contenant des images sont rejetées avec le code HTTP 400 avant tout
appel de cible. La valeur `"auto"`, ou l’absence du champ, conserve l’intersection automatique.

## Tâches du sous-agent v2 chiffrées

Il existe une limitation importante pour les sous-agents Codex v2 ([issue #92](https://github.com/lidge-jun/opencodex/issues/92)).
Un parent natif peut envoyer la tâche d'un travailleur nouvellement généré uniquement sous forme de texte chiffré créé pour le natif.
ChatGPT back-end. Un fournisseur externe ne peut pas lire cette charge utile.

Pour une telle requête, un combo filtre ses cibles éligibles sur les routes ChatGPT natives canoniques,
y compris après un échec autorisant une nouvelle tentative. Si le combo ne comporte aucune cible capable de déchiffrer la tâche, opencodex s’arrête
avant expédition et retours HTTP 400 :

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

Cela empêche la tâche d’être envoyée à un fournisseur qui ne recevrait aucune instruction lisible.
Les tâches en texte clair lisibles utilisent la stratégie combo normale.

Vous disposez de quatre options de récupération :

1. Sélectionnez un modèle ChatGPT natif pour l'enfant.
2. Ajoutez une cible ChatGPT native canonique au combo.
3. Utilisez la surface v1 pour la délégation entre différents fournisseurs.
4. Si vous contrôlez l'appelant, renvoyez la tâche sous forme de contenu en texte brut v2 `agent_message`.

Voir [Surface sous-agent](/fr/guides/sub-agent-surface/) pour les modes v1/base/v2 et le chiffrement complet
flux de travail des tâches.

<a id="operator-model-profiles-and-cost-tiers-for-jev"></a>

## Profils de modèle de l’opérateur et niveaux de coût pour JEV

Chaque cible JEV accepte une note facultative `modelProfile` (512 caractères maximum) et un niveau de coût relatif facultatif `costTier` (`"low"`, `"medium"` ou `"high"`). Par défaut, une cible sans profil intégré reste décrite comme ayant des capacités non spécifiées. Les décisions TypeSafe, System One et modèle reçoivent la note dans `state.operator_notes` ; les descriptions de choix Decisions ajoutent la note brute. Définissez `decisionTrustModelProfiles: true` sur un combo JEV pour appliquer le contrat de profils fiables selon le backend :

- TypeSafe et System One : la note recadrée remplit l’entrée `instructions.model_profiles` de cette cible lorsqu’aucun profil intégré n’existe. Les profils intégrés restent prioritaires ; une note d’opérateur les complète sans les remplacer.
- Points de terminaison Decisions : chaque description de choix utilise le profil résolu (profil intégré, ou note d’opérateur à défaut) au lieu de la note brute.
- Modèle opencodex : chaque description d’option inclut le profil résolu uniquement lorsque le commutateur est actif. Si la charge utile développée du modèle ou l’enveloppe sérialisée de l’invocateur (y compris l’éventuel champ de raisonnement) dépasse 64 KiB, le backend réessaie depuis les lignes d’origine avec quota et sans expansion des profils fiables. Le modèle ne reçoit la requête reconstruite que si elle tient dans 64 KiB ; sinon JEV renvoie le repli `invalid` sans invoquer le modèle.

Le commutateur absent ou `false` n’ajoute aucune expansion de profils fiables ; lorsque les niveaux de coût sont aussi omis, la charge utile de décision est inchangée.

`targets[].costTier` est un niveau relatif facultatif de coût des ressources attribué par l’opérateur : `"low"`, `"medium"` ou `"high"`. Présent, il ajoute `cost_tier` aux critères structurés et une clause de coût relatif aux descriptions de critères, de choix Decisions et d’options du backend modèle. Il ne change jamais l’éligibilité, l’ordre de repli, les listes d’effort ni la politique de facturation ou de quota du fournisseur. Omis, avec `decisionTrustModelProfiles` absent ou `false`, la charge utile reste inchangée ; `null` efface `costTier` via l’API ou `--targets-file`. Les deux sont réservés à JEV et opt-in.

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

Exécutez cette commande sur un combo JEV existant.

## Gérer les combos

### Tableau de bord

Ouvrez le tableau de bord local et choisissez **Modèles → Combos**. L'espace de travail crée, modifie, renomme et supprime
les combos. Les sélecteurs de modèles incluent les modèles masqués : la visibilité ne concerne que les listes externes, pas la sélection interne des combos. Sélectionner un modèle masqué ne le rend pas visible. Le sélecteur de cible exclut toujours les fournisseurs désactivés, les combos imbriqués et les fournisseurs JEV réservés au service de décision.

Chaque cible affiche aussi un badge de quota en direct : **Disponible**, **Quota épuisé** ou **Quota inconnu**.
L’éditeur bloque Enregistrer et Créer pour une raison de quota uniquement lorsque chaque cible utilisable dispose d’une confirmation serveur encore valide indiquant que la limite d’inférence liée à ses identifiants configurés est épuisée. Les quotas de compte, de modèle, de recherche et de MCP fournis uniquement à titre d’affichage, ainsi que les informations de routage absentes ou expirées, ne déclenchent pas ce blocage. Le blocage expire à la réinitialisation applicable ou à l’expiration de la validité des données et fait l’objet d’une nouvelle vérification lorsque la page devient active ou visible ; Actualiser recharge à la fois les données des combos et les quotas.

### CLI

Les commandes principales sont :

```bash
ocx combo list
ocx combo show <id>
ocx combo set <id> --targets provider/model[:weight],...
ocx combo remove <id> --yes
```

`set` accepte également `--strategy`, `--sticky`, `--effort`, `--alias`, `--native-alias`,
`--display-name`, `--description` et `--rename-from`. Utilisez `-` comme valeur de `--effort`, `--alias`,
`--display-name` ou `--description` pour effacer ce champ. `--native-alias` exige un alias de modèle natif non qualifié actuellement
pris en charge et un nom d’affichage non vide. `create` et `update` sont des alias pour `set` ; `delete` est un alias pour
`remove` ; et les mêmes sous-commandes sont disponibles sous `ocx route combo`.

### Gestion API

Les clients sans interface utilisent `GET`, `PUT` et `DELETE` sur `/api/combos`. `GET` liste les définitions
normalisées, `PUT` en crée ou en remplace une et peut en renommer une, tandis que `DELETE` utilise le paramètre
de requête `id`. L’authentification et les détails des requêtes et réponses se trouvent dans la
[Gestion API référence](/fr/reference/management-api/).

Pour la configuration persistante complète, voir [Configuration](/fr/reference/configuration/).

## Référence de configuration

Les combos sont stockés dans l'objet `combos` de niveau supérieur, saisi par l'identifiant du combo :

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| Champ | Obligatoire | Par défaut | Règles |
| --- | --- | --- | --- |
| `targets` | Oui | — | Tableau ordonné non vide de `{ provider, model, weight? }` cibles configurées. Les paires provider/model en double sont rejetées. |
| `targets[].weight` | Non | `1` | Entier de 1 à 10 000. Utilisé par `round-robin` et `random` ; ignoré par `failover`, `least-used` et `reset-window`. |
| `strategy` | Non | `"failover"` | Valeurs autorisées : `"failover"`, `"round-robin"`, `"random"`, `"least-used"`, `"reset-window"` et `"jev"`. JEV décide uniquement de la première cible éligible et de l’effort ; le fallback Combo ordinaire gère les tentatives suivantes. |
| `stickyLimit` | Non | `1` | Nombre entier de 1 à 100 requêtes réussies par sélection à tour de rôle. S’applique uniquement à `round-robin`. |
| `defaultEffort` | Non | `null` | `low`, `medium`, `high`, `xhigh`, `max` ou `ultra` ; appliqué uniquement lorsque l'appelant omet ses efforts et que la cible annonce son soutien. |
| `reasoningEffortMode` | Non | `"strict"` | `strict` ou `adaptive` ; choisit l’intersection des capacités et la normalisation par cible. |
| `imageInput` | Non | `"auto"` | `"auto"` ou `"disabled"`. `"auto"` publie les images uniquement si toutes les cibles les prennent en charge ; `"disabled"` impose le texte seul, retire les images des modalités publiées et rejette les requêtes qui en contiennent avant leur distribution. |
| `alias` | Non | aucun | Identifiant de modèle public tronqué facultatif ; utilisez les règles d'alias ci-dessus. Une valeur vide est stockée sans alias. |
| `nativeAlias` | Non | `false` | Autoriser explicitement un `alias` natif nu actuellement pris en charge à avoir la priorité sur le routage et le catalogue. Jamais déduit de l'alias. |
| `displayName` | Non | aucun | Étiquette de catalogue délimitée en affichage uniquement. Obligatoire et non vide lorsque `nativeAlias` est vrai. |
| `description` | Non | aucun | Description de ligne de catalogue en affichage uniquement, avec les mêmes limites que `displayName`. Sans valeur, le texte généré `Routed via opencodex → combo (combo).` est conservé. |

## Dépannage

### Pourquoi `combo/<id>` renvoie 404 ?

L'identifiant du combo est inconnu. La réponse est HTTP 404 de type `invalid_request_error`. Courir
`ocx combo list`, vérifiez l'orthographe et la casse, et confirmez que votre commande de gestion a écrit sur le même
exécution d'une instance opencodex qui reçoit des requêtes de modèle.

### Pourquoi est-ce que je reçois `combo_unavailable` ?

Chaque cible est actuellement inéligible : par exemple, son fournisseur est désactivé, il est en phase de refroidissement,
elle a déjà été tentée pour cette requête, ou une tâche v2 chiffrée l'exclut. Vérifier la cible
état du fournisseur et erreurs récentes en amont. Pour les temps de recharge, suivez d’abord la valeur `Retry-After` observée, puis les en-têtes de réinitialisation Codex, puis le `cooldownMs` configuré ; à défaut, le fallback en amont s’applique (5 secondes pour les codes `1302`/`1305`, 10 minutes pour une fenêtre d’utilisation épuisée, quel que soit le statut HTTP, ou pour un échec d’identifiants ou de facturation, 60 secondes sinon). Un `Retry-After` explicite est plafonné à 24 heures, les autres temps de recharge à 10 minutes, puis réessayez.

### Pourquoi mon alias a-t-il été rejeté ?

Vérifiez d'abord la grammaire des alias et les noms réservés. Un alias en double ou une forme non valide est rejeté comme
HTTP 400. Un alias barre oblique dont le premier segment est un espace de noms de compte Codex configuré est rejeté
comme HTTP 409 ; choisissez un autre espace de noms d’alias. Le CLI et le tableau de bord affichent l'adresse exacte du serveur.
message de validation.

### Pourquoi le basculement s'est-il arrêté après la première erreur ?

L’erreur était terminale plutôt que spécifique à la cible. Corriger une entrée invalide,
gérer un refus de politique ou corriger l’origine de la demande rejetée. Les combos ne sautent pas dans ces cas-là.

## Compatibilité des paramètres facultatifs

Exception aux erreurs 400 terminales : l'enveloppe opaque d'OpenRouter (`Provider returned error` avec `code: 400`, aucun `type` et `metadata.raw: "ERROR"`), ou un rejet structuré de `user`, une valeur non prise en charge pour `reasoning.effort`/`reasoning_effort`, un rejet d’entrée d’image propre à un modèle (`param: input`), ou le refus d’un média d’entrée que la route ne peut pas lire (`unsupported_input_modality`), ainsi qu'après l'enveloppe fournisseur exacte `{"code":"invalid-argument","error":"Invalid reasoning effort."}`. Lorsqu'une cible de combo refuse l'effort de raisonnement demandé, le combo réessaye d'abord cette cible au niveau d'effort publié immédiatement inférieur, un niveau par refus et dans la limite du budget d'envoi partagé ; cela s'applique à tout refus d'effort reconnu. Si aucun niveau inférieur ne réussit, un refus correspondant à l'une des formes ci-dessus passe à une autre cible sans refroidir la cible rejetée, en conservant le 400 initial de cette cible lorsqu'il ne reste plus d'envoi disponible pour le niveau suivant ; les autres refus d'effort restent terminaux. Une route qui refuse le média de la requête avec le code `unsupported_input_modality` avance de la même façon. Ce sont des incompatibilités pour cette requête, et non la preuve que la cible est défaillante. Les requêtes directes conservent leur réparation unique par rétrogradation d'effort. La récupération de compatibilité ne transforme pas silencieusement `none` en un effort différent et n'élargit pas le saut de combo à des requêtes invalides arbitraires. Le refus de sécurité, l’annulation et une sortie déjà commencée restent non rejouables. Une requête à cible unique renvoie toujours un rejet non résolu en amont.

[Canonical compatibility details](/guides/combos/#request-local-target-compatibility).

## Réservation d’une tentative de récupération

Une tentative de récupération activée par `cooldownReprobe: { enabled: true }` appartient uniquement à la requête qui l’a réservée ; les autres requêtes restent soumises aux délais de refroidissement enregistrés. La réservation est conservée pendant l’attente et la sélection JEV. Une cible redevenue utilisable pendant l’attente peut être réessayée si son délai enregistré n’a pas changé. Un nouvel enregistrement annule la réservation de cette cible. Un succès ne supprime que le délai inchangé de la cible ayant répondu ; les cibles non essayées et les nouveaux échecs conservent leurs délais. La désactivation du fournisseur, les quotas, l’admissibilité de la requête et l’annulation restent vérifiés. Voir les [réglages et limites](/guides/combos/#retry-all-cooled-targets-opt-in).

## Combos suggérés

Dans l’espace Combos, générez un brouillon de basculement pour un modèle partagé ou ajoutez une cible manquante à un combo existant. Les cartes ignorées restent masquées dans ce navigateur. Excluez des fournisseurs des suggestions via `comboSuggestionExcludedProviders` dans `config.json`. Les membres existants sont conservés. Les cibles facturées à l’usage suivent les règles de consentement.
