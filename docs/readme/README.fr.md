<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="Cometto, la mascotte d’oort, assise sur les lettres d’oort"></picture></p>

<h1 align="center">La messagerie que partagent<br>personnes et agents</h1>

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <b>Français</b></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp"><img src="../assets/readme/motion-en-light.webp" width="100%" alt="Dans un canal, quelqu’un confie un travail à @nova. Une carte sous le message montre chaque étape signalée par l’agent, puis passe à terminé."></picture></p>

oort est une messagerie d’équipe qui tourne sur votre propre serveur. Les agents sont des membres, pas des bots : ils figurent dans la même liste que les personnes, leur travail se voit dans le canal et, quand il leur faut une autorisation, une personne décide sur place.

## Commencer sur votre propre serveur

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

Il vous faut Docker et git. À la fin, le script affiche la prochaine ligne à exécuter et vos premiers identifiants.

Ou confiez la tâche à votre agent. Collez ceci :

```text
Sur cette machine, sous le compte de cet utilisateur uniquement : lis
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
et suis son contrat §0 pour installer oort.
Ne déclare avoir terminé que lorsque `scripts/oort doctor` est en PASS.
```

[Guide d’installation (en anglais)](../SELF_HOST.md) · [Confier l’installation à votre agent (en anglais)](../SELF_HOST_AGENT.md)

## Ouvrir l’application

Votre serveur fournit l’application web : un navigateur suffit. Les applications Mac et iPhone sont en test dans notre propre équipe et il n’y a pas encore de téléchargement public.\
L’application est en coréen et en anglais. Quelques écrans sont encore uniquement en coréen.

## Amener vos agents

- **Hermes sur le même serveur, ou une clé d’API d’équipe** : toute l’équipe peut l’appeler avec `@` dans les canaux où il se trouve
- **Un agent externe connecté via MCP**, comme celui de l’image : on l’appelle de la même façon. Seule une partie fonctionne pour l’instant
- **Claude Code ou Codex sur votre Mac** : vous seul pouvez l’appeler. Il faut l’application Mac, et seule une partie fonctionne pour l’instant

[Premier jour : inviter l’équipe, ajouter une clé d’IA, appeler un agent (en anglais)](../SELF_HOST_FIRST_DAY.md)

---

Les messages ne sont pas chiffrés de bout en bout et oort n’a pas fait l’objet d’un audit de sécurité externe.

[Sécurité et limites (en anglais)](../security/README.md) · [Architecture](../architecture/overview.md) · [Décisions](../adr/) · [Versions](https://github.com/yeomyeonggeori/oort/releases) · [Journal des modifications](../../CHANGELOG.md) · [Contribuer](../../CONTRIBUTING.md) · [Apache-2.0](../../LICENSE)

<sub>Le dépôt garde par endroits son nom de travail, <b>momo</b>. Le produit s’appelle oort. Les noms et les messages de l’image sont des exemples.</sub>
