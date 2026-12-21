// preset YAML 的统一解析/写回：DSH 的 `!!js` 表达式在 source/patch 里是自定义 tag。
// 生产代码（控制台改写 preset）和生成器共用这一份 schema，避免一处能读、一处报 unknown tag。
import yaml from 'js-yaml';

export class JsExpr {
  constructor(expr) { this.expr = String(expr); }
}

const JS_TYPE = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data) => new JsExpr(data),
  represent: (value) => value.expr,
  instanceOf: JsExpr,
});

export const PRESET_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TYPE]);

export function loadPresetYaml(text) {
  return yaml.load(text, { schema: PRESET_YAML_SCHEMA });
}

export function dumpPresetYaml(value) {
  return yaml.dump(value, { schema: PRESET_YAML_SCHEMA, lineWidth: -1, noRefs: true });
}
