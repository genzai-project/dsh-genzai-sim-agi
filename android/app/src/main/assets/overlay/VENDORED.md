# 悬浮页打包副本（P72-S8）

本目录里以下文件是 `plugins/dsh-genzai-sim-agi/mobile/` 的**逐字节副本**（由 `node scripts/build-android-overlay-assets.mjs` 生成，勿手改）：

- `playback-tempo.js` ← `plugins/dsh-genzai-sim-agi/mobile/playback-tempo.js` · sha256 `92d4545c3f8ccede56160d87921b0123fffc285bf768cda09f550dcf5ce51b89`
- `pet-tempo.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-tempo.js` · sha256 `25697eaedbf987ac582c1e73175b4bd869518cf5d10c81406c401d3b5645864a`
- `pet-cache.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-cache.js` · sha256 `d83433ef28a602709f6dced203cb84466a7046a87f8bf99972a25c1b0a9435d2`
- `pet-sync.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-sync.js` · sha256 `6213d2eab70246d3aff3d34603974d43bc16e4970ff4c4ec595eb44345583653`
- `pet-asset-loader.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-asset-loader.js` · sha256 `32ce03de5af808ed13749293877632fa121f0f134ce0ebeba81580dfcc187710`
- `motion-graph.js` ← `plugins/dsh-genzai-sim-agi/mobile/motion-graph.js` · sha256 `337482403bb40c116db6fb1e07dc193dc12726939919959d3042fb41e848c8aa`
- `pet-motion.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-motion.js` · sha256 `7a80a120c00fb8ce79c622f9c19da5fb19a269faab29d106be755c119370da26`
- `pet-player.js` ← `plugins/dsh-genzai-sim-agi/mobile/pet-player.js` · sha256 `907e5aef3a4047c697cb8f6872f73f8d6e2d6ae6f0be16dcb63fc540eae03c4c`
- `ui.js` ← `plugins/dsh-genzai-sim-agi/mobile/ui.js` · sha256 `308e27af3980a1ba31f22593b2a08ccf2715a6bc51c9e847aee7d56973e5f0f3`

手写文件：`index.html`、`overlay.css`、`overlay-core.js`、`overlay.js`。
悬浮页只读共享 IndexedDB `genzai-mobile-pet` 的已校验素材，离线本地动；不加载聊天/配对/同步模块、不发网络请求、不拿密钥。
门禁：`node scripts/build-android-overlay-assets.mjs --check` 与 `node scripts/test-android-overlay.mjs`。
