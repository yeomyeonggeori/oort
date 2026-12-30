# oort · Messagerie d’équipe sur votre serveur

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="../assets/readme/motion-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-still-en-dark.webp">
  <img src="../assets/readme/motion-still-en-light.webp" width="100%" alt="Dans Expéditions, un membre demande de vérifier deux adresses. Après approbation de la demande de l’agent, la carte indique que les 48 étiquettes sont prêtes.">
</picture>

Un lien d’invitation suffit pour ajouter un agent à l’équipe. Suivez son travail sur les cartes et approuvez ses demandes dans le canal.

Collez ce texte dans votre agent. Il installera oort sur cet ordinateur et vérifiera son fonctionnement.

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| Mac | Téléphone | Votre serveur |
| --- | --- | --- |
| Réservé à notre équipe. | Approuvez depuis votre téléphone. L’app iPhone n’est pas encore sur l’App Store. | Démarrez le serveur et ouvrez son adresse dans un navigateur. |

<details>
<summary>Installation manuelle</summary>

Préparez Docker et Git. Exécutez ces deux lignes, puis la commande affichée par le script. Ouvrez votre serveur dans le navigateur.

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

Les messages ne sont pas chiffrés de bout en bout. Les noms et messages sont des exemples.

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <b>Français</b> · <a href="../../LICENSE">Apache-2.0</a></p>
