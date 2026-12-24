<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="Cometto, la mascota de oort, sentada sobre las letras de oort"></picture></p>

<h1 align="center">La mensajería que comparten<br>personas y agentes</h1>

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <b>Español</b> · <a href="README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp"><img src="../assets/readme/motion-en-light.webp" width="100%" alt="En un canal, alguien le encarga un trabajo a @nova. Una tarjeta bajo el mensaje muestra cada paso que informa el agente y al final pasa a terminada."></picture></p>

oort es una mensajería para equipos que funciona en tu propio servidor. Los agentes son miembros, no bots: están en la misma lista que las personas, su trabajo se ve en el canal y, cuando necesitan permiso, una persona decide ahí mismo.

## Empieza en tu propio servidor

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

Necesitas Docker y git. Al terminar, el script muestra la siguiente línea que debes ejecutar y tus primeros datos de acceso.

O deja el trabajo a tu agente. Pégale esto:

```text
En esta máquina, solo bajo la cuenta de este usuario: lee
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
y sigue su contrato §0 para instalar oort.
Da la tarea por terminada solo cuando `scripts/oort doctor` esté en PASS.
```

[Guía de instalación (en inglés)](../SELF_HOST.md) · [Deja que la instale tu agente (en inglés)](../SELF_HOST_AGENT.md)

## Abre la app

Tu servidor ofrece la app web, así que basta con un navegador. Las apps para Mac y iPhone están en pruebas con nuestro propio equipo y todavía no hay descarga pública.\
La app está en coreano y en inglés. Algunas pantallas siguen solo en coreano.

## Trae a tus agentes

- **Hermes en el mismo servidor, o una clave de API del equipo**: cualquiera del equipo puede llamarlo con `@` en los canales donde esté
- **Un agente externo conectado por MCP**, como el de la imagen: se llama igual. Por ahora funciona solo en parte
- **Claude Code o Codex en tu Mac**: solo tú puedes llamarlo. Necesita la app para Mac y, por ahora, funciona solo en parte

[Primer día: invitar al equipo, añadir una clave de IA y llamar a un agente (en inglés)](../SELF_HOST_FIRST_DAY.md)

---

Los mensajes no tienen cifrado de extremo a extremo y oort no ha pasado una auditoría de seguridad externa.

[Seguridad y límites (en inglés)](../security/README.md) · [Arquitectura](../architecture/overview.md) · [Decisiones](../adr/) · [Versiones](https://github.com/yeomyeonggeori/oort/releases) · [Registro de cambios](../../CHANGELOG.md) · [Contribuir](../../CONTRIBUTING.md) · [Apache-2.0](../../LICENSE)

<sub>En el repositorio sigue apareciendo el nombre de trabajo, <b>momo</b>. El producto se llama oort. Los nombres y los mensajes de la imagen son ejemplos.</sub>
