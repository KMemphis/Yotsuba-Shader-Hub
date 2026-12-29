# Yotsuba Shader Hub

Aplicación de escritorio de Yotsuba Shader: instala y actualiza el compilador (`yotsuba`) y los plugins de motores, incluye la documentación offline, la web con el playground y el foro de la comunidad. Se publica con su propio versionado, independiente de los releases del compilador.

Este repositorio contiene:

- `Apps/YotsubaShader.Hub`: la app de escritorio (Svelte 5 + ASP.NET Core/Photino) y su interfaz en `ui/`.
- `Apps/YotsubaShader.Community`: el servidor que conecta el foro del Hub con un canal de Discord.
- `Apps/YotsubaShader.Community.Contracts`: los contratos compartidos entre el Hub y el servidor de la comunidad.
- `scripts/hub/`: empaquetado con Velopack, construcción del contenido offline y utilidades del Hub.
- `.github/workflows/`: CI y publicación de releases del Hub.

El compilador, la biblioteca y los plugins viven en [KMemphis/YotsubaShader](https://github.com/KMemphis/YotsubaShader) y se publican en NuGet (`YotsubaShader.Compiler.CLI`). La web y la documentación viven en [KMemphis/YotsubaShader-Web](https://github.com/KMemphis/YotsubaShader-Web).

## Desarrollo

Requisitos: .NET SDK 10 y Node 22.

```bash
# Interfaz
cd Apps/YotsubaShader.Hub/ui
npm ci
npm run check
npm run build

# Hub
dotnet run --project Apps/YotsubaShader.Hub
```

El Hub busca el contenido offline en `content/` (paquete publicado) o, en desarrollo, en `Apps/YotsubaShader.Hub/ui/dist`, `Web/learn/dist` y `Web/dist` (o en `compiler/Web/...`).

Para el servidor de la comunidad en local:

```bash
Community__Mode=dev ASPNETCORE_URLS=http://127.0.0.1:5080 dotnet run --project Apps/YotsubaShader.Community
YOTSUBA_COMMUNITY_URL=http://127.0.0.1:5080 dotnet run --project Apps/YotsubaShader.Hub
```

## Shader Viewer

Abre un `.csproj`, lista sus shaders (clases con un método `[ShaderStage]`) y los ejecuta con WebGPU. No tiene editor: vigila los archivos y vuelve a compilar al guardar desde cualquier editor. Los proyectos abiertos, los valores, los passes y las miniaturas se guardan en la carpeta de datos del Hub (`viewer/`), nunca en el proyecto. También la lista de modelos 3D usados, común a todos los proyectos (`models.json`). No se usa localStorage para eso: el puerto cambia en cada arranque y el navegador lo trata como otro sitio.

- `Apps/YotsubaShader.Hub/Viewer/`: carga el proyecto con Roslyn, compila con `YotsubaShader.Compiler.Library` y pasa de SPIR-V a WGSL con la librería nativa del paquete `YotsubaShader.Compiler.CLI`. La versión de los tres está en `YotsubaVersion`, en `YotsubaShader.Hub.csproj`. No hace falta cambiarla a mano: `.github/workflows/update-compiler.yml` mira NuGet cada tres horas y, si hay un YotsubaShader nuevo, lo prueba en los seis sistemas, sube la versión del Hub y lo publica. También se puede lanzar a mano desde Actions.
- `Apps/YotsubaShader.Hub/ui/src/viewer/`: la pantalla y el dibujo.

Los modelos GLB y glTF con animaciones se reproducen con cualquier shader: el visor mueve los vértices en la GPU (`rig.ts`) antes de que el shader los lea. Se admiten huesos, nodos que se mueven y morph targets. Si el shader declara una lista de matrices de huesos, como `[ArrayLength(72)] public mat4[] Bones`, recibe las matrices y los vértices sin mover, con `Joints` y `Weights`, y los mueve él mismo.

Un comentario junto al uniform define su control: `public float Glow; // ui: 0..2 step 0.01 default 0.5` o `// ui: color`.

Además:

- **Exportar** (`ExportPanel.svelte`, `record.ts`, `EngineExport.cs`): PNG con o sin fondo, GIF y vídeo MP4 en bucle, con la canción si la hay, y el shader para MonoGame, KNI, FNA, Godot y Unity con los valores de ese momento. MonoGame sale en un `.zip` con una carpeta por plataforma (DesktopGL, WindowsDX, DirectX12, DesktopVK, iOS y Android) y una clase de C# con los valores. Si una plataforma no compila, el resto sale igual y el panel dice cuál falta y por qué.
- **Valores**: variantes con nombre, línea para comparar dos variantes o dos shaders, valores al azar que se pueden deshacer y claves en una línea de tiempo (`tracks.ts`).
- **Entradas**: entorno HDRI (`environment.ts`), y canción o cámara web como textura (`live.ts`).
- **Revisar**: lupa con el valor exacto de cada píxel (NaN, infinito, mayor que 1), malla, normales, UV y huesos del modelo, y tiempo de GPU de cada pass.
- **Modo exposición** a pantalla completa y abrir el shader en el editor instalado, en su línea o en la del error (`Editors.cs`).

En macOS la cámara necesita el texto de `Info.plist` y el permiso de la firma que escribe `scripts/hub/pack.sh`; con `dotnet run` el sistema puede negarla.

Para verlo en un navegador durante el desarrollo, `dotnet run --project Apps/YotsubaShader.Hub -- --serve` sirve el Hub sin ventana y escribe su dirección.

## Contenido offline

El sitio con el playground referencia los proyectos del compilador que están junto a `Web/`, así que para construir el contenido completo se clona el repositorio del compilador dentro de `compiler/` (ignorado por git) y `YotsubaShader-Web` dentro de `compiler/Web`:

```bash
git clone --recursive https://github.com/KMemphis/YotsubaShader.git compiler
git clone https://github.com/KMemphis/YotsubaShader-Web.git compiler/Web
(cd compiler && bash ThirdParty/ShadowDusk/tools/restore.sh)
bash scripts/hub/build_content.sh /tmp/hub-content
```

`build_content.sh` usa `HUB_WEB_ROOT` si está definido; si no, `Web/` o `compiler/Web`. El audio de narración de learn no se incluye salvo que se ejecute con `HUB_INCLUDE_AUDIO=1`.

## Publicar un release

Los releases usan etiquetas `vX.Y.Z` en `main` de este repositorio. Al publicar un GitHub Release (estable) se ejecuta `.github/workflows/release.yml`:

1. `validate` comprueba la etiqueta y que el commit pertenezca a `main`.
2. `content` compila una sola vez la interfaz del Hub, learn (`--strict-i18n`), la web con el playground y su backend WebAssembly, usando el checkout de `KMemphis/YotsubaShader` (input `compiler_ref`, por defecto `main`) y de `KMemphis/YotsubaShader-Web`.
3. `publish-hub` publica el Hub autocontenido en los seis RID, le añade ese contenido bajo `content/`, lo comprueba con `YotsubaShaderHub --selftest` y lo empaqueta con Velopack (`vpk`, misma versión que el paquete `Velopack` del Hub).
4. `release-assets` sube los instaladores y paquetes y, al final, los índices `releases.<canal>.json` que usa la actualización automática.

El canal de Velopack es el RID (`osx-arm64`, `win-x64`...), igual que en `Updates/AppUpdater.cs`. Los instaladores se renombran a `Yotsuba-Shader-Hub-<rid>.<ext>`.

Para reintentar un release estable sin mover la etiqueta, ejecuta manualmente el workflow desde `main` con `tag=vX.Y.Z`.

## Actualizaciones

El Hub consulta los releases de este repositorio (`KMemphis/Yotsuba-Shader-Hub`) para actualizarse a sí mismo y consulta nuget.org para saber si hay una versión nueva del compilador. La versión del Hub y la del compilador son independientes.

## Prueba local del empaquetado

Con `vpk` 1.2.161 instalado y el contenido ya construido:

```bash
bash scripts/hub/pack.sh 0.0.0-local osx-arm64 /tmp/hub-content /tmp/hub-out
```
