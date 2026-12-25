---
description:
globs:
alwaysApply: true
---

# MasterGo iOS SwiftUI Component Specification v2.0

先读取工具返回的资源清单，用 nodeIds 定位设计图层，核对状态为 downloaded 的本地资源和 resourceName。仅补充导出缺失的图片或图标，无法获取时明确报告。不要将网页的内联 SVG 占位符写入原生视图。

## Core Contents

- Project Environment Setup
- MasterGo DSL to SwiftUI Mapping Rules
- Component Development Workflow

---

## Project Environment Setup

### Environment Check

Check if the iOS project is properly initialized:

- `.xcodeproj` / `Package.swift` exists
- SwiftUI sources present
- `Assets.xcassets` exists

### Recommended Project Structure

```
project-root/
├── Sources (or App target)/
│   ├── <AppName>App.swift         # @main entry
│   └── Features/
│       └── <feature>/
│           ├── <PageName>View.swift
│           └── Components/        # Reusable views
└── Assets.xcassets/
    └── <feature>.imageset/        # Image resources (from design)
```

---

## MasterGo DSL to SwiftUI Mapping Rules

| DSL | SwiftUI | Notes |
|---|---|---|
| FRAME vertical flex | `VStack` | `alignment`/`spacing` from DSL |
| FRAME horizontal flex | `HStack` | |
| FRAME absolute children | `ZStack` + `.offset` / `.position` | only for absolutely positioned children |
| FRAME with background/border/padding | view + `.background/.padding/.overlay` | |
| GROUP | `ZStack` | overlay container |
| TEXT | `Text` | `.font(.system(size:))`, `.foregroundColor` |
| PATH (icon) | `Image` (asset) or SF Symbol when an exact match exists | never hand-draw path data |
| Image fill | `Image` (asset) | |

### Dimension Mapping

- DSL px values map 1:1 to points (pt) for sizes/padding/spacing; font sizes are pt.
- Colors: `Color(red:green:blue:)` with 0–1 components (convert `#RRGGBB` by /255). Do NOT invent color utility types unless the project already has them.
- `borderRadius` → `.cornerRadius(<r>)` (or `.clipShape(RoundedRectangle(cornerRadius:))`).
- Absolute offsets: `.offset(x:y:)` or `.position(x:y:)` with DSL relative values.

### Typography Mapping

- `fontSize` → `.font(.system(size: <size>))`
- `fontWeight` 400/500/600/700 → `.weight(.regular/.medium/.semibold/.bold)`
- Custom fonts only when registered in the project; otherwise system font.
- Alignment: `textAlign` → `.multilineTextAlignment(...)`.

### Placeholder Rules (CRITICAL)

- Long text: put `T{sectionIndex}|{nodeId}` inside the string literal exactly: `Text("T3|1:2")`. Then call `applyDesign` with `targetLang: "swift"`; the server escapes `\ "`, newlines, and prevents `\(... )` interpolation breakage.
- Icons: prefer asset images (`Image("<name>")`) from `Assets.xcassets`. Do NOT inline SVG markup into Swift strings.

### Image & Asset Handling

1. Network URL fills → download into `Assets.xcassets/<name>.imageset` （补齐 Contents.json，核实后再引用）.
2. Dash/gradient backgrounds → SwiftUI `LinearGradient` / shape fills; no CSS.
3. SVG paths → asset files on disk; never hand-write path data.

---

## Component Development Workflow

### 1. Component Analysis

- Identify view type: pure display → plain `View` struct; local UI state → `@State`; shared/business state → `@Binding`/`@StateObject` per project convention.
- Extract colors, sizes, fonts, images from DSL; list interactive elements and scroll containers.

### 2. Architecture Confirmation (BREAK POINT)

Present the view tree + state approach + asset list to the user; only proceed after approval.

### 3. Component Development

- One screen = one file; reusable parts extracted into `Components/`.
- Safe area: respect the design's status-bar content but use SwiftUI safe-area APIs for layout; do not hardcode status-bar heights as fixed spacers unless the design requires an exact replica.

### 4. Validation Checklist

- [ ] Previews/renders without layout warnings
- [ ] Colors/sizes/fonts match DSL values exactly
- [ ] Images/icons display from `Assets.xcassets`
- [ ] No raw CSS strings; no hand-written path data
- [ ] Placeholder texts replaced via applyDesign (swift) — no residue
- [ ] Interactive states visually distinct
