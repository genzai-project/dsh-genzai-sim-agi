// 解析 preset source/patch 的统一入口：必须带 `!!js` 自定义 tag。
export { loadPresetYaml, dumpPresetYaml, JsExpr, PRESET_YAML_SCHEMA as YAML_SCHEMA } from '../src/preset-yaml.js';
