---
title: Sélecteur de modèles de Codex App
description: Comment les modèles opencodex apparaissent dans Codex App, Codex CLI et Codex TUI par l'intermédiaire du catalogue Codex partagé.
---

Par défaut : `false`. Avec `"omitDisabledNativeModels": true` dans `config.json`, puis `ocx sync`, les lignes natives désactivées sont omises du catalogue, du cache et de la découverte HTTP au format Codex. Le modèle d’héritage natif validé avant omission conserve les métadonnées des lignes routées. Les requêtes directes gardent leur routage habituel. Les descriptions de masquage ci-dessous concernent le comportement par défaut.

opencodex ne modifie pas Codex App. Il écrit la même configuration et le même catalogue de modèles Codex
que ceux utilisés par Codex CLI et TUI. Le serveur d'application lit cet état partagé, mais certaines versions
de Codex Desktop appliquent dans le moteur de rendu une seconde liste d'autorisation distante et peuvent
encore retirer les lignes routées du sélecteur.

Les entrées OpenAI utilisent deux routes d'identification : la connexion Codex native et le transport par
clé API avec espace de noms `openai-apikey/<model>`. Le simple passage de `codexAccountMode` entre Pool et
Direct ne change pas les identifiants du sélecteur. Toutefois, lorsque les lignes qualifiées par compte sont
activées avec `codexAccountPickerEnabled` et que `codexAccountNamespaces` contient des sélecteurs admissibles
dont les comptes associés existent toujours, opencodex ajoute une ligne
`<selector>/<native-openai-model>` distincte pour chaque compte associé et masque les lignes natives non
qualifiées du sélecteur Codex. Les libellés des sélecteurs sont des noms publics choisis par l'utilisateur et
n'ont aucune signification intégrée quant au rôle du compte. Choisir une ligne qualifiée utilise exclusivement
le compte associé, ne change pas le compte Pool actif et échoue de façon fermée au lieu de changer de compte
si la cible n'est pas disponible. Si le catalogue Codex propre à un compte contient un identifiant visible de
la famille OpenAI, pris en charge par l'API mais absent de l'ensemble statique d'opencodex, cet identifiant
exact est conservé sous forme de ligne qualifiée pour les sélecteurs admissibles du compte principal. Il
n'est ni copié vers un compte sans rapport, ni ajouté aux listes de modèles non qualifiés ou accessibles par
clé API. La ligne est reconnue d'après la structure de champs d'une véritable entrée de catalogue, ce qui
filtre les entrées mal formées ; cela ne prouve pas que l'identifiant provient d'une réponse en amont, car le
cache appartient à l'utilisateur. Consultez les
[sélecteurs exacts de compte Codex](/fr/reference/configuration/routing/#sélecteurs-exacts-de-comptes-codex).

`gpt-daybreak-blue-latest` suit cette règle d'observation uniquement pour les lignes qualifiées par compte et
n'est pas ajouté à la liste d'autorisation native non qualifiée. Une entrée `customModels` distincte et
explicite peut présenter le même modèle sous le nom `openai/gpt-daybreak-blue-latest` par
l'intermédiaire du fournisseur canonique de transfert de la connexion Codex :

```json
{
  "customModels": [
    {
      "id": "daybreak-codex-forward",
      "provider": "openai",
      "modelId": "gpt-daybreak-blue-latest"
    }
  ]
}
```

Seuls ce fournisseur, ce point de terminaison et cet identifiant de modèle exacts reçoivent l'instantané de
capacités Sol épinglé : la fenêtre par défaut est de 272 000 jetons, avec compactage automatique à 244 800. Avec une fenêtre étendue à 922 000 jetons, le compactage passe à 829 800. La ligne reprend aussi l’échelle de
raisonnement native et les métadonnées des outils Codex. OpenCodex vérifie que le compte a accès à `gpt-daybreak-blue-latest`,
puis envoie le modèle compatible avec `daybreak_blue` le plus récent pour ce compte. Un modèle précis peut être choisi dans les paramètres du fournisseur OpenAI (Codex login). Dans le journal, `wireModel` indique le modèle envoyé.
