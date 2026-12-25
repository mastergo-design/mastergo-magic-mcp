---
description:
globs:
alwaysApply: true
---

# MasterGo Android Compose Component Specification v2.0

先读取工具返回的资源清单，用 nodeIds 定位设计图层，核对状态为 downloaded 的本地资源和 resourceName。仅补充导出缺失的图片或图标，无法获取时明确报告。不要将网页的内联 SVG 占位符写入原生视图。

## Core Contents

- Project Environment Setup
- MasterGo DSL to Compose Mapping Rules
- Component Development Workflow

---

## Project Environment Setup

### Environment Check

Check if the Android project is properly initialized:

- `settings.gradle*` / `build.gradle*` exists
- An app module with `src/main/java/...` (or kotlin) sources
- Compose BOM / `androidx.compose` dependencies present
- `src/main/res/drawable` directory exists

### Recommended Project Structure

```
project-root/ (app module)
├── src/main/java/<pkg>/
│   ├── MainActivity.kt            # @Composable entry
│   └── ui/<feature>/
│       ├── <PageName>Screen.kt    # Main screen composable
│       └── components/            # Reusable composables
└── src/main/res/
    ├── drawable/                  # Image/vector resources (from design)
    └── values/                    # themes/colors if the project uses them
```

---

## MasterGo DSL to Compose Mapping Rules

| DSL | Compose | Notes |
|---|---|---|
| FRAME vertical flex (`flexDirection:column`) | `Column` | `verticalArrangement` / `horizontalAlignment` from DSL alignment |
| FRAME horizontal flex (`flexDirection:row`) | `Row` | `horizontalArrangement` / `verticalAlignment` |
| FRAME absolute children | `Box` + `Modifier.offset` | Only when children are absolutely positioned |
| FRAME with background/border/padding | `Box`/`Surface` + `Modifier.background/.padding/.border` | |
| GROUP | `Box` | overlay container |
| RECTANGLE | `Box` + background | |
| TEXT | `Text` | textStyle from DSL font |
| PATH (icon) | `Icon` (`painterResource`) or `Image` | 先导出成 PNG、WebP 或 VectorDrawable XML |
| Image fill | `Image` (`painterResource`) | |

### Dimension Mapping

- DSL px values map 1:1 to dp for sizes/padding/spacing, and to sp for font sizes. Do NOT add screen-adaptation wrappers unless the project already uses one.
- Colors: `Color(0xFFxxxxxx)` directly. Do NOT invent color utility classes.
- `borderRadius` → `RoundedCornerShape(<r>.dp)`.
- Absolute offsets: `Modifier.offset(x = <relativeX>.dp, y = <relativeY>.dp)`.

### Typography Mapping

- `fontSize` → `fontSize = <size>.sp`
- `fontWeight` 400/500/600/700 → `FontWeight.Normal/Medium/SemiBold/Bold`
- `color` → `color = Color(0xFFxxxxxx)`
- Custom font family only when declared in the project; otherwise default font.

### Placeholder Rules (CRITICAL)

- 图标导出后确认文件存在，再用 `painterResource(R.drawable.<name>)`。无障碍描述使用可读文本，禁止填入 SVG 源码。

- Long text: put `T{sectionIndex}|{nodeId}` inside the string literal exactly: `Text("T3|1:2")`. Then call `applyDesign` with `targetLang: "kotlin"`; the server escapes `\ " $` and newlines for the double-quoted literal.

### Image & Asset Handling

1. 图片直接写入 `src/main/res/drawable`，使用小写字母开头的资源名，不创建功能子目录。
2. Dashed/gradient backgrounds → shape semantics via Compose `Brush`/`background` modifiers; do not emit CSS.
3. 原始 SVG 必须先转为 VectorDrawable XML 或位图，不能直接存入 drawable。

---

## Component Development Workflow

### 1. Component Analysis

- Identify widget type: pure display → `@Composable fun`; local UI state → `remember`/`mutableStateOf`; business state → hoist state to caller/ViewModel per project convention.
- Extract colors, sizes, fonts, images from DSL; list interactive elements and scrollable areas.

### 2. Architecture Confirmation (BREAK POINT)

Present the composable tree + state approach + resource list to the user; only proceed after approval.

### 3. Component Development

- One screen = one file under `ui/<feature>/`; reusable parts extracted into `components/`.
- RTL: prefer `padding(start=…, end=…)` semantics where the project supports it.
- Safe area: handle status/navigation bars via the project's existing insets handling; do not hardcode bar heights from the design.

### 4. Validation Checklist

- [ ] Renders without overflow warnings
- [ ] Colors/sizes/fonts match DSL values exactly
- [ ] Images/icons display from `src/main/res/drawable` (no missing-resource errors)
- [ ] No raw CSS strings remain; no hand-written path data
- [ ] Placeholder texts replaced via applyDesign (kotlin) — no `@@SVG:` / `T{si}|` residue
- [ ] Interactive states (pressed/disabled/loading) visually distinct
