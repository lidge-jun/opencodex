---
title: Admission des corps de requête entrants
description: Effet de l'augmentation des limites de corps sur les requêtes HTTP simultanées, les tentatives et le décompte mémoire.
---

La [référence de configuration des fournisseurs](/fr/reference/configuration/providers/) décrit
`maxInboundBodyBytes`, la taille décodée maximale d'un corps JSON entrant. La valeur par défaut
reste 256 MiB et les valeurs configurées restent comprises entre 1 MiB et 512 MiB. Redémarrez le
proxy après avoir modifié la limite afin que l'écouteur et les lecteurs utilisent ensemble la
valeur voulue.

Le budget partagé est de 1 GiB par défaut. L'augmenter ne supprime pas les compromis
décrits ci-dessous concernant la file et la rétention pendant le cycle de vie des réponses.

## Choisir explicitement le budget partagé

`maxConcurrentInboundBodyBytes` est un réglage facultatif de **premier niveau** dans
`config.json`, exprimé en octets. Sa valeur par défaut est **1 GiB (`1073741824`)**. Une valeur absente, `0` ou invalide utilise cette valeur par défaut.
Un entier positif valide est borné à **512 MiB–2 GiB (`536870912`–`2147483648`)** lors
de son utilisation. Redémarrez le proxy après modification. Tous les écouteurs d'un même
processus partagent un seul budget, distinct de `appOwnedMemoryBudgetMb`.

Pour choisir une limite de 512 MiB par requête et activer explicitement un budget partagé
de 2 GiB, ajoutez ces champs au premier niveau de votre `config.json`, puis redémarrez :

```json
{
  "maxInboundBodyBytes": 536870912,
  "maxConcurrentInboundBodyBytes": 2147483648
}
```

Ce choix de l'opérateur augmente le pic potentiel de consommation mémoire. Le proxy ne
détecte pas automatiquement la RAM disponible et ne choisit pas le budget en fonction de celle-ci.

## Augmenter la limite modifie la simultanéité

Quand la limite effective dépasse 256 MiB, chaque requête HTTP concernée doit réserver toute
sa marge par requête **avant toute lecture du corps**. Ces réservations partagent le budget
`maxConcurrentInboundBodyBytes` du processus, dont la valeur par défaut est **1 GiB**.

Avant la fin de l'analyse JSON avec contrôle de taille, ni un petit `Content-Length` ni un petit
corps compressé sur le réseau ne réduisent la réservation. L'admission ne considère pas ces
valeurs comme une preuve fiable de la taille décodée ou normalisée du JSON.

Après une analyse JSON réussie dans les limites de taille, le lecteur réduit la réservation
au maximum des octets observés sur le réseau, des octets décodés et de la mesure existante du
JSON normalisé lorsqu'un traducteur fournit un budget pour cette mesure. La réservation ne
peut que diminuer et reste plafonnée à la marge initiale par requête ; une mesure du JSON
normalisé supérieure à cette marge ne l'augmente jamais. Les contrôles UTF-8 et de JSON
resérialisé sont conservés ; la longueur d'entrée ne remplace pas la taille potentiellement
plus grande du JSON normalisé.

Avec le **budget partagé par défaut de 1 GiB** et une **limite de 512 MiB par requête**,
**deux envois non encore analysés** peuvent réserver toute leur marge. Tant qu'une requête
précédente conserve une réservation, même d'**un octet**, il reste moins de 1 GiB : une seule
marge complète supplémentaire peut donc être admise à la fois. La valeur par défaut limite
ainsi toujours la simultanéité avec une limite de 512 MiB par requête.

Définir explicitement `maxConcurrentInboundBodyBytes` à `2147483648` choisit **2 GiB** et
permet jusqu'à **4 envois réservant chacun 512 MiB** avant l'analyse et les réductions après
mesure. Ce budget de 2 GiB ne fixe pas un plafond de 4 requêtes après l'analyse : par exemple,
**8 très petites requêtes peuvent diffuser leur réponse simultanément** lorsque les réservations
réduites laissent de la place aux admissions suivantes, sous réserve du budget partagé et
des autres limites.

La réservation réduite reste détenue pendant le travail asynchrone et l'attente du fournisseur,
jusqu'à la fin du flux de réponse (EOF), une erreur ou la fin de l'annulation. L'analyse seule
ne la libère pas. Si le client se déconnecte, elle reste détenue jusqu'à la fin de l'annulation
côté producteur. Elle est libérée exactement une fois, même si erreur, abandon et annulation
se produisent en concurrence.

Les points de terminaison POST concernés sont `/v1/responses`, `/v1/responses/compact`,
`/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`,
`/v1/images/generations`, `/v1/images/edits` et `/v1/alpha/search`.
Les images, la recherche et le comptage de jetons conservent leurs limites configurables
existantes par corps. Les modifications d’images via le pont xAI ont aussi un plafond fixe de 100 MiB par requête. La limite la plus basse s’applique. Les traductions directes internes et les appels combo ne réservent pas
une deuxième marge HTTP. Les limites de gestion, d'audio, d'historique de contexte et de
WebSocket restent inchangées.

Pour les corps non compressés, ce contrôle supplémentaire ne s'applique que si la valeur
effective de `maxInboundBodyBytes` dépasse 256 MiB. Omettre ce réglage par requête ou le définir
à `0` conserve sa valeur par défaut de 256 MiB et laisse le contrôle inactif. Omettre ou mettre
à zéro `maxConcurrentInboundBodyBytes` choisit au contraire le budget partagé par défaut de 1 GiB,
sans désactiver un contrôle déjà actif. Les limites existantes sur le nombre de requêtes et
les autres ressources continuent de s'appliquer.

## Corps compressés

Un corps avec un `Content-Encoding`, par exemple zstd, partage le budget quelle que soit la limite
par requête, car un petit envoi peut se décompresser en un grand corps. Codex et Remote Link
envoient de tels corps. Avec une limite de 256 MiB au plus, la requête réserve **quatre fois son
`Content-Length`**, avec un minimum de 8 MiB et sans dépasser la limite par requête, avant la lecture du corps. Sans `Content-Length`, elle
réserve toute la limite par requête. Après l'analyse, la réservation est ajustée à la taille
mesurée. Des nombres comme `1e20` sont plus longs une fois écrits en entier : cette taille peut donc
dépasser la réservation, qui augmente alors comme décrit ci-dessous.

Un corps qui se décompresse au-delà de sa réservation doit d'abord réserver toute la taille qu'il peut
atteindre. Un seul corps de ce type à la fois peut dépasser le budget partagé. Le suivant attend
qu'une place se libère, devant les envois de la file. S'il n'y en a pas au bout de 120 secondes, il est
refusé avec un HTTP **503** et `Retry-After: 5`. Un corps peut se décompresser jusqu'à la plus grande de ces deux valeurs : 200 fois sa
taille compressée ou 8 MiB, sans jamais dépasser la limite par requête. Un corps plus grand est refusé
avec un HTTP **413**, ou **400** sur `/v1/chat/completions`.

## Refus temporaire ou corps trop volumineux

Si la marge complète est temporairement indisponible, la requête peut rejoindre une **file
FIFO de 32 requêtes en attente au maximum**, avec une **attente limitée à 120 secondes**.
Pendant l'attente, l'application ne lit pas les corps des requêtes. Une réduction après mesure ou une libération
finale permet d'admettre les requêtes dans l'ordre de la file. Une requête abandonnée pendant
l'attente est retirée de la file et son corps non lu est annulé sans être consommé.

Une file pleine ou une attente expirée entraîne HTTP **503**, `Retry-After: 1` et le code
d'erreur `server_busy`, avant l'analyse du corps ou l'envoi au fournisseur. Les corps non lus
sont annulés lors du refus. Les clients Messages et de comptage de jetons reçoivent une erreur
au format Anthropic de type `overloaded_error` ; les clients compatibles OpenAI reçoivent
`server_error`. Les contrôles d'authentification et d'origine précèdent l'admission et la mise
en file.

Respectez l'en-tête de nouvelle tentative et la temporisation du client. L'attente bornée et
les réservations mesurées réduisent les refus de capacité évitables, sans éliminer toutes les
réponses 503. Augmenter encore la limite par requête ne résout pas un épuisement durable de
la capacité.

Un corps dépassant sa limite par requête suit toujours le traitement HTTP **413** existant.
Une taille déclarée excessive emprunte cette voie plutôt que de devenir un refus pour serveur
occupé.

## Limite d'objets et de tableaux

Le corps JSON d'une requête peut contenir au maximum **1 000 000 d'objets et de tableaux**. Cette limite est fixe et indépendante de `maxInboundBodyBytes`. Le proxy les compte avant d'analyser le corps. Au-delà, il répond par HTTP **413** et aucun fournisseur n'est contacté. `/v1/chat/completions` répond **400**, comme pour tout corps qu'il ne peut pas lire. Un client WebSocket reçoit un message d'erreur avec le statut 413. Les messages d'une connexion vocale en direct déjà ouverte sont traités séparément.

Les crochets et accolades à l'intérieur des chaînes ne comptent pas, donc les longs textes et les images ne sont pas concernés. La plus grande session réelle mesurée pour cette limite en comptait environ 11 000. Si une requête l'atteint, envoyez des définitions d'outils moins nombreuses ou plus simples, ou démarrez une conversation plus courte.

## Plusieurs requêtes très volumineuses à la fois

Les requêtes contenant plus de **20 000 objets et tableaux** partagent en plus une limite fixe de **4 000 000** pour tout le processus. Une requête compte depuis la lecture de son corps jusqu'à la fin de sa réponse. Les requêtes plus petites ne comptent jamais, et une requête volumineuse qui est seule est toujours acceptée.

Une requête volumineuse qui ne tient pas à côté des autres est refusée par HTTP **503** avec `Retry-After: 5`. Aucun fournisseur n'est contacté et le refus ne compte pas comme un échec du fournisseur. Renvoyez la requête après le délai indiqué. Le corps de l'erreur suit l'API du client. La plupart des clients reçoivent le code d'erreur `server_busy`. Un client Gemini reçoit `error.code` 503 avec `error.status` `UNAVAILABLE`, et un client Ollama ne reçoit qu'un texte dans `error`. Un client WebSocket reçoit un message d'erreur avec le statut 503 et `server_busy`. Si le message refusé oriente ou poursuit un tour en cours, ce tour continue.

Les messages volumineux qui orientent ou poursuivent un même tour s'additionnent jusqu'à la fin de ce tour. Un message suivant peut donc être refusé même si aucune autre requête n'est en cours. Le proxy vérifie si le message tiendrait une fois que toutes les autres requêtes auraient libéré leur charge. Si oui, le refus est le 503 `server_busy` réessayable ci-dessus ; seul le message est refusé et le tour continue. Si le tour en cours à lui seul dépassait encore la limite, le proxy envoie une trame d’erreur WebSocket avec le statut **413** et le code `inbound_body_too_large`. Son champ `headers` ne contient pas `Retry-After`. Le tour continue pour que le client envoie un message plus petit ou l'annule. Attendre ne sert alors à rien, car la place du tour n'est libérée qu'à la fin du tour.

`GET /api/system/memory` indique dans `requestContainers` le total actuel, le total le plus élevé et le nombre de refus.

## Ce que mesure le budget

Le budget configuré compte des unités d'admission : les marges complètes avant l'analyse,
puis les réservations mesurées. Il **ne préalloue ni 2 GiB ni le volume configuré** et
**ne borne ni la RSS du processus ni le tas des objets analysés**. Le décodage, les chaînes,
les graphes d'objets, les copies de requêtes et les autres états de l'application consomment
de la mémoire supplémentaire ; la consommation réelle peut donc dépasser le budget.

Choisir 2 GiB au lieu du budget partagé par défaut de 1 GiB double la réservation totale
possible. Avec une limite de 512 MiB par requête, ce choix explicite admet jusqu'à quatre envois
complets avant l'analyse au lieu de deux, ce qui augmente le pic potentiel de consommation mémoire.
Choisissez le budget selon la marge mémoire de votre déploiement. Une limite par requête
inférieure ou égale à 256 MiB laisse ce contrôle inactif pour les corps non compressés, quel que
soit le budget partagé.

Conservez si possible la limite par requête par défaut. Augmentez-la volontairement si un
parcours avec un historique volumineux l'exige, en tenant compte du pic mémoire potentiellement
plus élevé et de l'attente bornée.
