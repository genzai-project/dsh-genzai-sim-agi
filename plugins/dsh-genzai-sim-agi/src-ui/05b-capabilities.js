/* eslint-disable */
/* ============================================================================
 * 自动生成 —— 勿手改！
 * 源：src/capabilities/catalog.js（能力目录唯一真源）
 * 重新生成：node scripts/gen-capabilities.mjs
 * 校验：node scripts/gen-capabilities.mjs --check
 *
 * 本文件只放数据；前端专属辅助（NAV/PAGES 派生）在 05c-capability-helpers.js（手写）。
 * 改能力目录改后端 source，构建 lib/client.js 前会先跑本生成器。
 * ========================================================================== */
const CAPABILITY_CATALOG = Object.freeze([
  {
    "id": "text",
    "label": "文字",
    "icon": "字",
    "group": "skill",
    "page": {
      "id": "text",
      "title": "文字",
      "desc": "统一在 DSH 配置文字模型：查看、测试、分配；写字、总结、提取、整理都走它。",
      "statusCards": [
        {
          "id": "dsh-source",
          "title": "DSH 模型服务",
          "value": "$catalog.ok ? \"已连接\" : \"不可用\"",
          "sub": "$catalog.ok ? \"共 \" + $count($catalog.models) + \" 个模型\" : \"读不到真实目录，不会用旧目录代替\"",
          "tone": "$catalog.ok ? \"ok\" : \"warn\""
        },
        {
          "id": "dsh-default",
          "title": "DSH 默认模型",
          "value": "$catalog.default ? $catalog.default.model : \"未设置\"",
          "sub": "$catalog.default ? $catalog.default.provider : \"到 DSH 模型设置里选\"",
          "tone": "$catalog.default ? \"\" : \"warn\""
        },
        {
          "id": "qwen4-local",
          "title": "本地 Qwen4",
          "value": "$catalog.qwen4 ? $catalog.qwen4.label : \"未配置\"",
          "sub": "$catalog.qwen4 ? $catalog.qwen4.hint : \"DSH 当前目录没有 Qwen4\"",
          "tone": "$catalog.qwen4 && $catalog.qwen4.state === \"ready\" ? \"ok\" : \"warn\""
        },
        {
          "id": "cloud-alternatives",
          "title": "云端备选",
          "value": "$count($catalog.models) + \" 个模型\"",
          "sub": "\"仅展示 DSH 目录；价格未核实前不进入受控调用，不会自动转付费\"",
          "tone": "\"\""
        }
      ],
      "settings": {
        "source": {
          "kind": "action",
          "read": "assignments",
          "write": "assign"
        },
        "stamp": "checkedAt",
        "section": {
          "title": "文字分配",
          "summary": "只保存给谁分配哪个 DSH 模型；模型目录/默认始终来自 DSH",
          "defaultCollapsed": true
        },
        "items": []
      },
      "lists": [],
      "actions": [
        "refresh",
        "test",
        "assign",
        "launcher",
        "launcher-run"
      ]
    },
    "tools": [
      "mcp__genzai__home_local_text"
    ],
    "promptSegments": []
  },
  {
    "id": "video",
    "label": "观影",
    "icon": "▣",
    "group": "skill",
    "page": {
      "id": "video",
      "title": "观影",
      "desc": "看懂已有的视频：画面、台词、关键帧和问答。只看懂，不生成。",
      "className": "qbw-video-page",
      "statusClassName": "qbw-video-cards",
      "statusCards": [
        {
          "id": "pipeline",
          "title": "看懂视频",
          "value": "$videoView.cards.pipeline.value",
          "sub": "$videoView.cards.pipeline.sub",
          "tone": "$videoView.cards.pipeline.tone"
        },
        {
          "id": "qa",
          "title": "问答",
          "value": "$videoView.cards.qa.value",
          "sub": "$videoView.cards.qa.sub",
          "tone": "$videoView.cards.qa.tone"
        },
        {
          "id": "library",
          "title": "片库",
          "value": "$videoView.cards.library.value",
          "sub": "$videoView.cards.library.sub",
          "tone": "$videoView.cards.library.tone"
        },
        {
          "id": "clips",
          "title": "高光",
          "value": "$videoView.cards.clips.value",
          "sub": "$videoView.cards.clips.sub",
          "tone": "$videoView.cards.clips.tone"
        }
      ],
      "defaultTab": "library",
      "tabsLabel": "观影分区",
      "tabs": [
        {
          "id": "library",
          "label": "片库",
          "lists": [
            {
              "id": "library",
              "kind": "button-list",
              "label": "本地片库",
              "hint": "$videoView.libraryHint",
              "from": "$videoView.libraryRows",
              "refresh": {
                "label": "刷新",
                "busyLabel": "读取中…"
              },
              "toolbar": {
                "className": "qbw-video-lib-toolbar",
                "search": {
                  "placeholder": "搜索标题/标签/笔记"
                },
                "selects": [
                  {
                    "key": "tag",
                    "options": [
                      {
                        "value": "",
                        "label": "全部标签"
                      }
                    ],
                    "optionsFrom": "$videoView.libraryTagOptions"
                  },
                  {
                    "key": "collection",
                    "options": [
                      {
                        "value": "",
                        "label": "全部合集"
                      }
                    ],
                    "optionsFrom": "$videoView.libraryCollectionOptions"
                  }
                ]
              },
              "filter": {
                "remote": true
              },
              "body": [
                {
                  "kind": "form",
                  "id": "library-add",
                  "className": "qbw-video-lib-add",
                  "errorHintPrefix": "",
                  "fields": [
                    {
                      "kind": "string",
                      "path": "bvid",
                      "autoComplete": "off",
                      "placeholder": "B站 BV 号，例如 BV1YheXzrEAw"
                    }
                  ],
                  "actions": [
                    {
                      "action": "library-scan",
                      "label": "扫描本地视频",
                      "busyLabel": "扫描中…",
                      "kind": "qbw-btn2",
                      "disabled": "$videoView.libraryBusy ? true : false"
                    },
                    {
                      "action": "library-add-watch",
                      "label": "收进片库",
                      "busyLabel": "收取中…",
                      "kind": "qbw-btn3",
                      "disabled": "$videoView.libraryBusy || !$form.bvid ? true : false",
                      "validate": {
                        "field": "bvid",
                        "pattern": "^BV[0-9A-Za-z]{10}$",
                        "style": "toast",
                        "error": "\"BV 号不对；示例 BV1YheXzrEAw\""
                      },
                      "args": {
                        "bvid": "$form.bvid"
                      }
                    }
                  ],
                  "note": "只存元数据，不下载 B站 视频"
                }
              ],
              "row": {
                "className": "qbw-video-library-row",
                "mainClassName": "qbw-video-lib-main",
                "titleClassName": "qbw-video-lib-title",
                "subClassName": "qbw-hint qbw-video-path",
                "badgePosition": "title",
                "cover": {
                  "className": "qbw-video-lib-cover",
                  "src": "$row.cover",
                  "alt": "$row.title",
                  "fallback": "$row.kindLabel"
                },
                "title": "$row.title",
                "sub": "$row.sub",
                "note": "$row.note"
              },
              "buttons": [
                {
                  "inline": "tag",
                  "label": "标签",
                  "disabled": "$videoView.libraryBusy ? true : false"
                },
                {
                  "inline": "collection",
                  "label": "合集",
                  "disabled": "$videoView.libraryBusy ? true : false"
                },
                {
                  "action": "library-remove",
                  "label": "删除到回收站",
                  "kind": "qbw-btn3",
                  "disabled": "$videoView.libraryBusy ? true : false",
                  "args": {
                    "id": "$row.id"
                  },
                  "confirm": {
                    "text": "$row.deleteText",
                    "danger": true
                  }
                }
              ],
              "inlineEdit": {
                "modes": [
                  {
                    "id": "tag",
                    "placeholder": "标签，逗号分隔",
                    "split": "，,",
                    "unique": true,
                    "initial": "$join($row.tagList, \"，\")",
                    "emptyError": "先填标签；多个用逗号分隔",
                    "action": "library-tag",
                    "args": {
                      "id": "$row.id",
                      "tags": "$inline.values",
                      "mode": "set"
                    },
                    "saveLabel": "保存",
                    "cancelLabel": "取消"
                  },
                  {
                    "id": "collection",
                    "placeholder": "合集名，例如 周末看",
                    "split": null,
                    "initial": "",
                    "emptyError": "先填合集名",
                    "action": "library-collection",
                    "args": {
                      "id": "$row.id",
                      "name": "$inline.text"
                    },
                    "saveLabel": "保存",
                    "cancelLabel": "取消"
                  }
                ]
              },
              "status": {
                "loading": {
                  "when": "$videoView.libraryLoading ? true : false",
                  "text": "正在读片库…"
                },
                "error": {
                  "when": "$videoView.libraryError ? true : false",
                  "error": "$videoView.libraryError.error",
                  "hint": "$videoView.libraryError.hint",
                  "soft": "$videoView.libraryError.soft"
                }
              },
              "empty": "还没有片…",
              "emptyDescription": "把 mp4 放进本地片库，或点「扫描本地视频」。"
            }
          ]
        },
        {
          "id": "qa",
          "label": "问答",
          "lists": [
            {
              "id": "qa",
              "kind": "readonly-table",
              "label": "最近问答",
              "hint": "$videoView.qaTotalText",
              "from": "$videoView.qaRows",
              "row": {
                "className": "qbw-video-qa-row",
                "titleClassName": "qbw-video-qa-q",
                "subClassName": "qbw-video-qa-a",
                "title": "$row.title",
                "sub": "$row.sub"
              },
              "status": {
                "loading": {
                  "when": "$videoView.qaLoading ? true : false",
                  "text": "正在读最近问答…"
                },
                "error": {
                  "when": "$videoView.qaError ? true : false",
                  "error": "$videoView.qaError.error",
                  "hint": "$videoView.qaError.hint",
                  "soft": "$videoView.qaError.soft"
                }
              },
              "empty": "还没有问答记录。",
              "emptyDescription": "在下面试问一次；答案会带时间码，材料没有会说「材料里没有」。"
            }
          ],
          "results": [
            {
              "kind": "form",
              "id": "ask",
              "title": "试问",
              "className": "qbw-video-qa-form",
              "errorHintPrefix": "下一步：",
              "fields": [
                {
                  "kind": "string",
                  "path": "source",
                  "placeholder": "片源：BV 号或本地文件名"
                },
                {
                  "kind": "select",
                  "path": "kind",
                  "options": [
                    {
                      "value": "",
                      "label": "自动判断"
                    },
                    {
                      "value": "local",
                      "label": "本地片"
                    },
                    {
                      "value": "bili",
                      "label": "B站"
                    }
                  ]
                },
                {
                  "kind": "string",
                  "path": "question",
                  "className": "qbw-video-qa-question",
                  "placeholder": "问题：第 3 分钟为什么好笑？",
                  "submitAction": "ask",
                  "blockId": "ask"
                }
              ],
              "actions": [
                {
                  "action": "ask",
                  "label": "发送问题",
                  "busyLabel": "提问中…",
                  "validate": {
                    "when": "$form.source && $form.question ? false : true",
                    "error": "先填片源和问题",
                    "hint": "片源写 BV 号或本地文件名；问题写得越具体越好"
                  },
                  "args": {
                    "source": "$form.source",
                    "question": "$form.question",
                    "kind": "$form.kind ? $form.kind : \"\""
                  }
                }
              ],
              "note": "$videoView.qaFrameNote"
            },
            {
              "kind": "error",
              "when": "$videoView.askError ? true : false",
              "error": "$videoView.askError.error",
              "hint": "$videoView.askError.hint",
              "hintPrefix": "下一步："
            },
            {
              "kind": "detail",
              "id": "answer",
              "when": "$videoView.answer ? true : false",
              "title": "答案",
              "text": "$videoView.answer.answer",
              "textClassName": "qbw-video-qa-answer-text",
              "badgesFrom": "$videoView.answerBadges",
              "metaClassName": "qbw-video-qa-meta",
              "metaFrom": "$videoView.answerMeta",
              "note": "$videoView.answerNote"
            }
          ]
        },
        {
          "id": "clips",
          "label": "高光",
          "lists": [
            {
              "id": "clips",
              "kind": "button-list",
              "label": "高光片段",
              "hint": "3 秒窗评分：能量 0.45 / 切点 0.35 / 台词 0.20；只剪本地片，删除只进回收站。",
              "from": "$videoView.clipRows",
              "row": {
                "className": "qbw-video-clip",
                "mainClassName": "qbw-video-clip-main",
                "titleClassName": "qbw-video-lib-title",
                "subClassName": "qbw-hint qbw-video-path",
                "badgePosition": "title",
                "cover": {
                  "className": "qbw-video-clip-cover",
                  "src": "$row.cover",
                  "alt": "$row.title",
                  "fallback": "没有封面"
                },
                "title": "$row.title",
                "sub": "$row.sub",
                "note": "$row.note",
                "notes": [
                  {
                    "when": "$row.shortFilm ? true : false",
                    "text": "\"片短，段数/时长已收\""
                  }
                ]
              },
              "buttons": [
                {
                  "href": "$row.playHref",
                  "label": "播放",
                  "kind": "qbw-btn3",
                  "when": "$row.playHref ? true : false"
                },
                {
                  "action": "clips-remove",
                  "label": "删除到回收站",
                  "kind": "qbw-btn3",
                  "disabled": "$videoView.clipBusy ? true : false",
                  "args": {
                    "id": "$row.id"
                  },
                  "confirm": {
                    "text": "删除这段高光到回收站？只移动文件，不会硬删。",
                    "danger": true
                  }
                }
              ],
              "status": {
                "loading": {
                  "when": "$videoView.clipsLoading ? true : false",
                  "text": "正在读高光…"
                },
                "error": {
                  "when": "$videoView.clipsError ? true : false",
                  "error": "$videoView.clipsError.error",
                  "hint": "$videoView.clipsError.hint",
                  "soft": "$videoView.clipsError.soft"
                }
              },
              "empty": "还没有高光…",
              "emptyDescription": "在「片库」页签选本地片，或用上面的「生成高光」跑一条。"
            }
          ],
          "results": [
            {
              "kind": "form",
              "id": "clip-gen",
              "title": "生成高光",
              "className": "qbw-video-clip-gen",
              "errorHintPrefix": "下一步：",
              "fields": [
                {
                  "kind": "select",
                  "path": "source",
                  "options": [
                    {
                      "value": "",
                      "label": "$videoView.clipPickLabel"
                    }
                  ],
                  "optionsFrom": "$videoView.clipSourceOptions"
                },
                {
                  "kind": "number",
                  "path": "count",
                  "min": 1,
                  "max": 10,
                  "title": "段数 1–10",
                  "value": 3
                },
                {
                  "kind": "number",
                  "path": "minSec",
                  "min": 6,
                  "max": 60,
                  "title": "最短秒数 6–60",
                  "value": 15
                },
                {
                  "kind": "number",
                  "path": "maxSec",
                  "min": 6,
                  "max": 120,
                  "title": "最长秒数 6–120",
                  "value": 45
                }
              ],
              "actions": [
                {
                  "action": "clips",
                  "label": "生成高光",
                  "busyLabel": "生成中…",
                  "disabled": "$videoView.clipBusy || !$videoView.localCount ? true : false",
                  "args": {
                    "source": "$form.source",
                    "count": "$form.count ? $num($form.count) : 3",
                    "minSec": "$form.minSec ? $num($form.minSec) : 15",
                    "maxSec": "$form.maxSec ? $num($form.maxSec) : 45"
                  }
                }
              ],
              "note": "$videoView.clipSourceNote"
            },
            {
              "kind": "error",
              "when": "$videoView.clipError ? true : false",
              "error": "$videoView.clipError.error",
              "hint": "$videoView.clipError.hint",
              "hintPrefix": "下一步："
            },
            {
              "kind": "detail",
              "id": "clip-done",
              "when": "$videoView.clipDone ? true : false",
              "text": "$videoView.clipDone",
              "textClassName": "qbw-hint"
            }
          ]
        },
        {
          "id": "settings",
          "label": "设置",
          "lists": [
            {
              "id": "models",
              "kind": "button-list",
              "label": "看懂视频要用的本地模型",
              "hint": "这里只查看看懂视频要用的本地模型是否就绪、最近测试结果；缺什么会直接说明，不在这里下载。听音模型在「听音」页。",
              "from": "$videoView.modelRows",
              "refresh": {
                "label": "刷新",
                "busyLabel": "刷新中…"
              },
              "notice": "$videoView.testSummary",
              "row": {
                "className": "qbw-video-model",
                "mainClassName": "qbw-video-model-main",
                "titleClassName": "qbw-video-model-name",
                "subClassName": "qbw-hint qbw-video-path",
                "badgePosition": "title",
                "title": "$row.label",
                "sub": "$row.sub",
                "notes": [
                  {
                    "when": "$row.note ? true : false",
                    "text": "$row.note",
                    "className": "qbw-hint"
                  },
                  {
                    "when": "$row.hint ? true : false",
                    "text": "$row.hint",
                    "className": "qbw-hint qbw-video-model-hint"
                  }
                ],
                "trailingFrom": "$row.trailing"
              },
              "buttons": [
                {
                  "action": "test-asr",
                  "label": "测试",
                  "busyLabel": "测试中…",
                  "kind": "qbw-btn3",
                  "when": "$row.test ? true : false",
                  "disabled": "$videoView.testing ? true : false",
                  "args": {}
                },
                {
                  "action": "test-asr",
                  "label": "按需",
                  "kind": "qbw-btn3",
                  "title": "人声分离按需运行；在「听音」页的设置里开",
                  "when": "$row.test ? false : true",
                  "disabled": true
                }
              ],
              "empty": "读不到模型清单",
              "emptyDescription": "先点「重新体检」确认缺哪项；模型装不上不影响已有功能。"
            }
          ],
          "settings": {
            "source": {
              "kind": "action",
              "read": "config",
              "write": "settings"
            },
            "stamp": "stamps",
            "reset": true,
            "section": {
              "title": "能力与开关",
              "summary": "改完点「保存」；有未保存改动时，10 秒静默刷新不会覆盖草稿。",
              "defaultCollapsed": false
            },
            "items": [
              {
                "kind": "select",
                "path": "asr.provider",
                "group": "说话识别",
                "label": "识别引擎",
                "hint": "自动：说话识别与音乐/歌词识别自动分配；也可以在这里固定一种本机引擎",
                "options": [
                  {
                    "value": "auto",
                    "label": "自动（本地优先）"
                  },
                  {
                    "value": "local-sensevoice",
                    "label": "SenseVoice（本地）"
                  },
                  {
                    "value": "local-qwen",
                    "label": "Qwen3-ASR（本地）"
                  },
                  {
                    "value": "cloud-dashscope",
                    "label": "云端 DashScope（默认关）"
                  }
                ]
              },
              {
                "kind": "switch",
                "path": "asr.auto",
                "label": "无字幕时自动听",
                "hint": "默认开；有字幕仍字幕优先；超过上限自动跳过（--asr 可强制）"
              },
              {
                "kind": "switch",
                "path": "asr.cloud",
                "label": "允许云端识别",
                "hint": "$videoView.cloudHint",
                "badge": "$videoView.asrKeyBadge"
              },
              {
                "kind": "select",
                "path": "asr.language",
                "label": "识别语言",
                "hint": "默认中文；auto 让引擎自己判断",
                "options": [
                  {
                    "value": "zh",
                    "label": "中文"
                  },
                  {
                    "value": "en",
                    "label": "英文"
                  },
                  {
                    "value": "ja",
                    "label": "日文"
                  },
                  {
                    "value": "ko",
                    "label": "韩语"
                  },
                  {
                    "value": "yue",
                    "label": "粤语"
                  },
                  {
                    "value": "auto",
                    "label": "自动判断"
                  }
                ]
              },
              {
                "kind": "switch",
                "path": "gpu.lease",
                "group": "显存",
                "label": "多个本机任务共用显存的排队开关",
                "hint": "默认开；优先级：发声 > 画画 > 文字/批处理，同级先来先跑；只排队不抢占。关掉后本页任务不申请排队"
              },
              {
                "kind": "readonly",
                "path": "gpu.ollama",
                "label": "本机额外模型服务",
                "hint": "$videoView.ollamaHint",
                "badge": "$videoView.ollamaBadge",
                "value": "$videoView.ollamaLoadedText"
              },
              {
                "kind": "readonly",
                "path": "gpu.lastOom",
                "label": "最近显存不足",
                "hint": "$videoView.oomHint",
                "badge": "$videoView.oomBadge",
                "value": "$videoView.oomText"
              },
              {
                "kind": "number",
                "path": "sidecar.port",
                "label": "本地转写服务端口",
                "hint": "只监听本机；1024–65535，默认 8765",
                "min": 1024,
                "max": 65535
              },
              {
                "kind": "number",
                "path": "sidecar.idleMinutes",
                "label": "空闲自动停（分钟）",
                "hint": "1–120 分钟，默认 10；空闲到点自动停，下次用时再启动",
                "min": 1,
                "max": 120
              }
            ],
            "footer": {
              "title": "测试",
              "actions": [
                {
                  "action": "test-asr",
                  "label": "测说话识别",
                  "busyLabel": "测试中…",
                  "kind": "qbw-btn2"
                }
              ],
              "notices": [
                {
                  "text": "改动只影响下一次调用",
                  "when": "$dirty ? false : true"
                }
              ]
            }
          },
          "results": [
            {
              "kind": "kv",
              "id": "env-check",
              "when": "$videoView.envCheck ? true : false",
              "rowsFrom": "$videoView.envCheckRows"
            }
          ],
          "panels": [
            {
              "id": "service",
              "title": "服务与接入",
              "summary": "本地组件启停 / 环境体检 / 本地模型与迁移信息；不含密钥",
              "defaultCollapsed": true,
              "body": [
                {
                  "kind": "rows",
                  "from": "$videoView.serviceRows",
                  "empty": "还没有服务状态",
                  "emptyDescription": "点「刷新状态」或「启动边车」后，边车/模型/路径会出现在这里",
                  "badgePosition": "title"
                },
                {
                  "kind": "actions",
                  "actions": [
                    {
                      "action": "start-sidecar",
                      "label": "启动本地转写服务",
                      "busyLabel": "启动中…",
                      "kind": "qbw-btn2"
                    },
                    {
                      "action": "stop-sidecar",
                      "label": "停止本地转写服务",
                      "busyLabel": "停止中…",
                      "kind": "qbw-btn3",
                      "disabled": "$videoView.sidecarRunning ? false : true"
                    },
                    {
                      "action": "check-env",
                      "label": "重新体检",
                      "busyLabel": "体检中…",
                      "kind": "qbw-btn2"
                    },
                    {
                      "kind": "refresh",
                      "label": "刷新状态",
                      "busyLabel": "刷新中…"
                    }
                  ]
                },
                {
                  "kind": "notes",
                  "items": [
                    {
                      "text": "$videoView.cacheNote"
                    },
                    {
                      "text": "$videoView.usageNote"
                    }
                  ]
                }
              ]
            },
            {
              "id": "music-pointer",
              "title": "听音设置入口",
              "defaultCollapsed": false,
              "body": [
                {
                  "kind": "notes",
                  "items": [
                    {
                      "text": "音乐理解、识曲、标签、深度听懂和曲库都在「听音」页设置和查看。"
                    }
                  ]
                },
                {
                  "kind": "actions",
                  "actions": [
                    {
                      "kind": "nav",
                      "label": "去听音页",
                      "tab": "music"
                    }
                  ]
                }
              ]
            }
          ]
        }
      ],
      "actions": [
        "library-scan",
        "library-add-watch",
        "library-tag",
        "library-collection",
        "library-collect",
        "library-remove",
        "qa-recent",
        "ask",
        "clips-list",
        "clips",
        "clips-remove",
        "settings",
        "check-env",
        "test-asr",
        "lease-release",
        "start-sidecar",
        "stop-sidecar"
      ],
      "lease": {
        "label": "释放租约",
        "busyLabel": "释放中…",
        "holderPath": "gpu.lease.kind",
        "availablePath": "gpu.lease.available",
        "untilPath": "gpu.lease.untilMs",
        "enabledPath": "gpu.lease.enabled"
      },
      "extras": [
        {
          "kind": "gpu",
          "id": "gpu",
          "source": "$gpu",
          "lease": true,
          "kindLabels": {
            "voice": "发声",
            "paint": "画画",
            "llm": "文字",
            "batch": "批处理"
          },
          "note": "说话识别固定用 CPU、不占显存；释放租约只让出排队位，不终止正在跑的任务"
        }
      ],
      "vocab": {
        "providers": [
          {
            "value": "auto",
            "label": "自动（本地优先）"
          },
          {
            "value": "local-sensevoice",
            "label": "SenseVoice（本地）"
          },
          {
            "value": "local-qwen",
            "label": "Qwen3-ASR（本地）"
          },
          {
            "value": "cloud-dashscope",
            "label": "云端 DashScope（默认关）"
          }
        ],
        "languages": [
          {
            "value": "zh",
            "label": "中文"
          },
          {
            "value": "en",
            "label": "英文"
          },
          {
            "value": "ja",
            "label": "日文"
          },
          {
            "value": "ko",
            "label": "韩语"
          },
          {
            "value": "yue",
            "label": "粤语"
          },
          {
            "value": "auto",
            "label": "自动判断"
          }
        ],
        "gpuKinds": {
          "voice": "发声",
          "paint": "画画",
          "llm": "文字",
          "batch": "批处理"
        },
        "qaFrameNote": "当前只看文字证据；关键帧请在观影页的「片库」查看画面。",
        "clipSourceNote": "高光只剪本地片：先把要剪的视频加进「片库」，再点「扫描」。"
      }
    },
    "tools": [
      "mcp__genzai__video_cli"
    ],
    "promptSegments": []
  },
  {
    "id": "music",
    "label": "听音",
    "icon": "♫",
    "group": "skill",
    "page": {
      "id": "music",
      "title": "听音",
      "desc": "听懂声音：说话、说话人、音乐、环境声和视频音轨。只负责听懂，不负责发声。",
      "statusCards": [
        {
          "id": "library",
          "title": "曲库",
          "value": "$num($library.songs) + \" 首\"",
          "sub": "$num($library.notes) + \" 条笔记 · 已标签 \" + $num($library.tagged) + \" · 最近听懂 \" + $count($library.recent)",
          "tone": "$num($library.songs) > 0 ? \"ok\" : \"\""
        },
        {
          "id": "identify",
          "title": "识曲",
          "value": "($identify.configured || $config.keys.acoustid.configured) ? \"已配置\" : \"未配置\"",
          "sub": "\"指纹 \" + ($identify.fpcalc.ready ? \"可用\" : \"缺 fpcalc\") + \" · 最近 \" + ($identify.lastAt ? $time($identify.lastAt) : \"—\")",
          "tone": "($identify.configured || $config.keys.acoustid.configured) ? ($identify.fpcalc.ready ? \"ok\" : \"warn\") : \"\""
        },
        {
          "id": "tags",
          "title": "标签",
          "value": "$tags.clap.ready ? (\"CLAP 就绪\" + ($tags.clap.kind === \"native\" ? \"（transformers 原生）\" : ($tags.clap.kind === \"laion\" ? \"（旧 laion）\" : \"\"))) : \"CLAP 未下载\"",
          "sub": "($tags.librosa ? \"librosa 就绪\" : \"缺 librosa\") + \" · 情绪/乐器/流派/场景 \" + $tags.enabledCount + \"/4\" + ($tags.labelSummary ? \" · \" + $tags.labelSummary : \"\")",
          "tone": "$tags.librosa && $tags.clap.ready ? \"ok\" : \"\""
        },
        {
          "id": "deep-listen",
          "title": "深度听懂",
          "value": "$deepListen.status === \"cooling\" ? \"已退回 CLAP\" : ($deepListen.running ? ($deepListen.loaded ? \"运行中\" : \"加载中\") : ($deepListen.installed ? \"已安装\" : \"未安装\"))",
          "sub": "$join([$deepListen.enabled === true ? \"可选\" : \"开关关着\", $deepListen.installed === true ? \"\" : \"装不上不影响 CLAP\", $deepListen.vramMiB > 0 ? \"显存 \" + $deepListen.vramMiB + \" MiB\" : \"\", $deepListen.last.ms > 0 ? \"最近 \" + $deepListen.last.ms + \"ms\" : \"\", $deepListen.status === \"cooling\" ? \"10 分钟内不重试\" : ($deepListen.note ? $deepListen.note : \"\")], \" · \")",
          "tone": "$deepListen.status === \"running\" || $deepListen.status === \"ready\" ? \"ok\" : ($deepListen.status === \"cooling\" ? \"bad\" : \"\")"
        }
      ],
      "settings": {
        "source": {
          "kind": "action",
          "read": "config",
          "write": "settings"
        },
        "stamp": "stamps",
        "maxHeight": 200,
        "reset": true,
        "section": {
          "title": "听音设置",
          "summary": "说话与说话人 / 音乐标签与识曲 / 深度听懂 · 改完点保存",
          "defaultCollapsed": true
        },
        "items": [
          {
            "kind": "switch",
            "path": "enabled",
            "label": "启用听音功能",
            "hint": "总开关；关掉后不再跑标签/识曲，曲库仍可看"
          },
          {
            "kind": "switch",
            "path": "tags.enabled",
            "group": "标签",
            "label": "音乐标签",
            "hint": "BPM / 调性 / 响度 / 人声频带（librosa）"
          },
          {
            "kind": "switch",
            "path": "tags.emotion",
            "label": "情绪标签",
            "hint": "CLAP 零样本；未下载不阻塞"
          },
          {
            "kind": "switch",
            "path": "tags.instruments",
            "label": "乐器标签",
            "hint": "CLAP 零样本"
          },
          {
            "kind": "switch",
            "path": "tags.genre",
            "label": "流派标签",
            "hint": "CLAP 零样本"
          },
          {
            "kind": "switch",
            "path": "tags.scene",
            "label": "场景标签",
            "hint": "CLAP 零样本"
          },
          {
            "kind": "switch",
            "path": "clap.enabled",
            "label": "CLAP 语义标签",
            "hint": "$tags.clap.ready ? (\"权重已就绪（\" + ($tags.clap.kind === \"native\" ? \"transformers 原生\" : ($tags.clap.kind === \"laion\" ? \"旧 laion\" : \"CLAP\")) + \"，\" + ($tags.clap.sizeLabel ? $tags.clap.sizeLabel : \"已装\") + \"）\") : \"未下载（native 约 586MB，可选）；装不上不影响 BPM/调性\"",
            "badge": "$tags.clap.ready ? \"就绪\" : \"未下载\""
          },
          {
            "kind": "switch",
            "path": "identify.enabled",
            "group": "识曲",
            "label": "听歌识曲",
            "hint": "只传指纹；没有 key 时降级为未配置",
            "badge": "($identify.configured || $config.keys.acoustid.configured) ? \"已配置\" : \"未配置\""
          },
          {
            "kind": "select",
            "path": "demucs",
            "label": "Demucs 人声分离",
            "hint": "默认按需；跑完清理临时人声",
            "options": [
              {
                "value": "off",
                "label": "关闭"
              },
              {
                "value": "on-demand",
                "label": "按需"
              },
              {
                "value": "always",
                "label": "总是"
              }
            ]
          },
          {
            "kind": "switch",
            "path": "speakers.enabled",
            "group": "说话人与听写",
            "label": "标说话人",
            "hint": "装了模型才生效；按需在 CPU 上跑，不占显存"
          },
          {
            "kind": "number",
            "path": "speakers.maxSpeakers",
            "label": "最多说话人",
            "hint": "0 = 自动；1–8",
            "min": 0,
            "max": 8
          },
          {
            "kind": "switch",
            "path": "stream.enabled",
            "label": "流式听写",
            "hint": "$stream.installed ? \"模型已装；开启后在 CPU 上流式听写，不占显存\" : \"未装模型；需要时再下载流式模型（不影响标签与识曲）\"",
            "badge": "$stream.installed ? \"就绪\" : \"未装\""
          },
          {
            "kind": "select",
            "path": "language",
            "label": "语言",
            "hint": "auto / 中文 / 英文 / 日文 / 韩语 / 粤语；不支持会报错，不静默降级",
            "options": [
              {
                "value": "auto",
                "label": "自动判断"
              },
              {
                "value": "zh",
                "label": "中文"
              },
              {
                "value": "en",
                "label": "英文"
              },
              {
                "value": "ja",
                "label": "日文"
              },
              {
                "value": "ko",
                "label": "韩语"
              },
              {
                "value": "yue",
                "label": "粤语"
              }
            ]
          },
          {
            "kind": "switch",
            "path": "deepListen.enabled",
            "group": "深度听懂",
            "label": "启用深度听懂",
            "hint": "默认开：只在调用时按需加载 4bit、走语音租约，跑完/空闲自动卸；关掉后角色调用会被拒绝",
            "badge": "按需"
          },
          {
            "kind": "number",
            "path": "deepListen.port",
            "label": "边车端口",
            "hint": "只绑 127.0.0.1；1024–65535，默认 8767",
            "min": 1024,
            "max": 65535
          },
          {
            "kind": "number",
            "path": "deepListen.idleMs",
            "label": "空闲卸载（分钟）",
            "hint": "默认 10 分钟；到点卸载模型、释放显存",
            "min": 1,
            "max": 120,
            "scale": 60000
          },
          {
            "kind": "number",
            "path": "deepListen.maxMemoryGiB",
            "label": "显存上限（GiB）",
            "hint": "默认 7；实测 6 装不下 4bit；装不下就退回 CLAP",
            "min": 1,
            "max": 24
          },
          {
            "kind": "switch",
            "path": "tts.enabled",
            "group": "朗读笔记",
            "label": "把听懂笔记念出来（交给发声）",
            "hint": "默认开；只在点「念最近一条」或角色调用时请求发声引擎，语音引擎没起会提示去发声页启动",
            "badge": "$tts.enabled ? \"开\" : \"关\""
          },
          {
            "kind": "number",
            "path": "tts.maxChars",
            "label": "最多字数",
            "hint": "默认 500；1–500；超出截断",
            "min": 1,
            "max": 500
          },
          {
            "kind": "text",
            "path": "dataRoot",
            "group": "数据根",
            "label": "自定义数据目录",
            "hint": "留空 = <数据根>/music；相对数据根或绝对路径",
            "placeholder": "<数据根>/music"
          },
          {
            "kind": "switch",
            "path": "preferLegacy",
            "label": "用旧根",
            "hint": "回退 data/video/music；旧根保留",
            "badge": "$config.preferLegacy ? \"旧根\" : \"新根\""
          }
        ],
        "footer": {
          "actions": [
            {
              "action": "speak",
              "label": "念最近一条",
              "busyLabel": "合成中…",
              "kind": "qbw-btn2",
              "disabled": "$tts.enabled === true ? false : true"
            },
            {
              "action": "test-tags",
              "label": "测标签",
              "busyLabel": "测试中…",
              "kind": "qbw-btn2"
            },
            {
              "action": "test-clap",
              "label": "测 CLAP",
              "busyLabel": "测试中…",
              "kind": "qbw-btn2"
            },
            {
              "action": "test-identify",
              "label": "测识曲",
              "busyLabel": "测试中…",
              "kind": "qbw-btn2"
            }
          ],
          "notices": [
            {
              "text": "\"AcoustID key：\" + (($identify.configured || $config.keys.acoustid.configured) ? \"已配置（不回显）\" : \"未配置；不影响标签/听歌\")",
              "when": "true"
            },
            {
              "text": "$musicSpeakSummary",
              "when": "$musicSpeakSummary ? true : false"
            },
            {
              "text": "$musicTestSummary",
              "when": "$musicTestSummary ? true : false"
            }
          ],
          "audio": {
            "when": "$musicAudioSrc ? true : false",
            "src": "$musicAudioSrc"
          }
        }
      },
      "lists": [
        {
          "id": "library",
          "kind": "readonly-table",
          "label": "曲库",
          "badge": "$num($library.songs) + \" 首\"",
          "hint": "看过的音乐类视频会自动出现在这里；标签缓存与听懂笔记都只读。",
          "group": {
            "id": "library",
            "title": "曲库与最近听懂",
            "summary": "曲库 / 最近听懂 · 标签缓存与听懂笔记都只读",
            "defaultCollapsed": true
          },
          "maxHeight": 160,
          "toolbar": {
            "search": {
              "placeholder": "搜索标题 / 来源 / 笔记"
            },
            "select": {
              "options": [
                {
                  "value": "",
                  "label": "全部来源"
                },
                {
                  "value": "bili",
                  "label": "B站"
                },
                {
                  "value": "local",
                  "label": "本地"
                },
                {
                  "value": "tag",
                  "label": "标签缓存"
                }
              ]
            }
          },
          "filter": {
            "fields": [
              "title",
              "sourceId",
              "note"
            ],
            "kindField": "kind"
          },
          "refresh": {
            "label": "刷新",
            "busyLabel": "读取中…"
          },
          "from": "$library.rows",
          "row": {
            "badgePosition": "title",
            "title": "$row.title ? $row.title : ($row.sourceId ? $row.sourceId : \"一首歌\")",
            "sub": "$join([$row.at ? $time($row.at) : \"\", $row.note ? $slice($row.note, 0, 90) : \"\", $row.sourceId && $row.kind !== \"tag\" ? \"来源 \" + $row.sourceId : \"\"], \" · \")",
            "badges": [
              {
                "when": "$eq($row.kind, \"bili\")",
                "text": "B站"
              },
              {
                "when": "$eq($row.kind, \"local\")",
                "text": "本地",
                "tone": "ok"
              },
              {
                "when": "$eq($row.kind, \"tag\")",
                "text": "标签缓存",
                "tone": "ok"
              }
            ]
          },
          "empty": "还没有曲…",
          "emptyDescription": "看过的音乐类视频会自动出现在这里；先在观影时留下音乐笔记，或跑一次标签。"
        },
        {
          "id": "recent",
          "kind": "readonly-table",
          "label": "最近听懂",
          "badge": "$count($library.recent) + \" 条\"",
          "hint": "只读笔记；点「念最近一条」把它交给发声页朗读。",
          "group": {
            "id": "library"
          },
          "from": "$library.recent",
          "row": {
            "title": "$row.title ? $row.title : ($row.sourceId ? $row.sourceId : \"一首歌\")",
            "sub": "($row.at ? $time($row.at) + \" · \" : \"\") + ($row.note ? $slice($row.note, 0, 120) : \"\")"
          },
          "empty": "还没有听懂笔记",
          "emptyDescription": "看过的音乐类视频会自动记一笔；深度听懂跑完也会补一条。"
        }
      ],
      "panels": [
        {
          "id": "tags",
          "title": "标签明细",
          "summary": "情绪 / 乐器 / 流派 / 场景 · 四组 top3",
          "defaultCollapsed": true,
          "maxHeight": 80,
          "body": [
            {
              "kind": "rows",
              "from": "$musicTagRows",
              "empty": "四组开关都关了；打开后才显示"
            }
          ]
        },
        {
          "id": "deep",
          "title": "深度听懂控制",
          "summary": "按需加载；不用时不占显存",
          "defaultCollapsed": true,
          "maxHeight": 80,
          "body": [
            {
              "kind": "actions",
              "actions": [
                {
                  "action": "deep-start",
                  "label": "启动",
                  "busyLabel": "启动中…",
                  "kind": "qbw-btn3",
                  "disabled": "$deepListen.installed === true && $deepListen.enabled === true && $deepListen.running !== true ? false : true"
                },
                {
                  "action": "deep-stop",
                  "label": "停止",
                  "busyLabel": "停止中…",
                  "kind": "qbw-btn3",
                  "disabled": "$deepListen.running === true ? false : true"
                }
              ]
            },
            {
              "kind": "notes",
              "items": [
                {
                  "text": "只在调用时按需加载 4bit、走语音租约；关掉后角色调用会被拒绝。装不上不影响 CLAP。"
                }
              ]
            }
          ]
        },
        {
          "id": "service",
          "title": "服务与接入",
          "summary": "数据根 / 迁移 / 边车 / 模型 / 谁能调用；页面不显示 token/key",
          "defaultCollapsed": true,
          "maxHeight": 140,
          "body": [
            {
              "kind": "rows",
              "from": "$musicServiceRows",
              "empty": "还没有服务状态",
              "emptyDescription": "点「刷新状态」或启动边车后，模型/路径/调用方会出现在这里"
            },
            {
              "kind": "actions",
              "actions": [
                {
                  "kind": "refresh",
                  "label": "刷新状态",
                  "busyLabel": "刷新中…"
                },
                {
                  "kind": "save",
                  "label": "保存设置",
                  "busyLabel": "保存中…"
                },
                {
                  "kind": "nav",
                  "label": "去观影页",
                  "tab": "video"
                }
              ]
            },
            {
              "kind": "notes",
              "items": [
                {
                  "text": "旧根不会被删；回退开关保存后下一次读取生效"
                }
              ]
            }
          ]
        }
      ],
      "statusNote": {
        "when": "$tags.clap.ready ? false : true",
        "text": "CLAP 未就绪（可选）：不影响 BPM/调性；需要时再下载约 586MB 的原生模型。"
      },
      "extras": [
        {
          "kind": "gpu",
          "id": "gpu",
          "source": "$gpu",
          "lease": true,
          "kindLabels": {
            "voice": "发声",
            "paint": "画画",
            "llm": "文字",
            "batch": "批处理"
          },
          "note": "标签/听写走 CPU、0 显存；只有深度听懂占显存，释放租约不杀正在跑的任务"
        }
      ],
      "actions": [
        "settings",
        "test-tags",
        "test-clap",
        "test-identify",
        "deep-start",
        "deep-stop",
        "speak"
      ],
      "lease": {
        "label": "释放租约",
        "busyLabel": "释放中…",
        "hideWhen": "$gpu.lease.enabled === false ? true : false",
        "kindLabels": {
          "voice": "发声",
          "bili": "B站",
          "main": "主循环",
          "work": "工作",
          "music": "听音",
          "video": "观影"
        },
        "holderPath": "gpu.lease.kind",
        "availablePath": "gpu.lease.available",
        "untilPath": "gpu.lease.untilMs",
        "enabledPath": "gpu.lease.enabled"
      }
    },
    "tools": [
      "mcp__genzai__home_music"
    ],
    "promptSegments": []
  }
]);
