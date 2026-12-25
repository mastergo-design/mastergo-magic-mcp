---
description:
globs:
alwaysApply: true
---

# MasterGo iOS UIKit Component Specification v2.0

先读取工具返回的资源清单，用 nodeIds 定位设计图层，核对状态为 downloaded 的本地资源和 resourceName。仅补充导出缺失的图片或图标，无法获取时明确报告。不要将网页的内联 SVG 占位符写入原生视图。

## Core Contents

- Project Environment Setup
- MasterGo DSL to UIKit Mapping Rules
- Component Development Workflow

---

## Project Environment Setup

### Environment Check

Check if the iOS project is properly initialized:

- `.xcodeproj` / `Package.swift` exists
- UIKit sources present (`UIViewController` / `UIView`)
- `Assets.xcassets` exists

### Recommended Project Structure

```
project-root/
├── Sources (or App target)/
│   ├── AppDelegate.swift / SceneDelegate.swift
│   └── Features/
│       └── <feature>/
│           ├── <PageName>ViewController.swift
│           └── Views/             # Reusable subviews
└── Assets.xcassets/
    └── <feature>.imageset/        # Image resources (from design)
```

---

## MasterGo DSL to UIKit Mapping Rules

| DSL | UIKit | Notes |
|---|---|---|
| FRAME vertical flex | `UIStackView(axis:.vertical)` | `distribution`/`alignment`/`spacing` from DSL |
| FRAME horizontal flex | `UIStackView(axis:.horizontal)` | |
| FRAME absolute children | plain `UIView` + subview frames | only for absolutely positioned children |
| FRAME with background/border/padding | `UIView` + `backgroundColor`/`layer.cornerRadius`/`layer.borderWidth` + layout margins | |
| GROUP | container `UIView` | |
| TEXT | `UILabel` | `font`, `textColor`, `textAlignment` |
| PATH (icon) | `UIImageView` (asset) | never hand-draw path data |
| Image fill | `UIImageView` | |

### Dimension Mapping

- DSL px values map 1:1 to points (pt) for frames/padding/spacing; font sizes are pt.
- Colors: `UIColor(red:green:blue:alpha:)` with 0–1 components.
- `borderRadius` → `layer.cornerRadius`; add `clipsToBounds` when the design clips.
- Absolute offsets: subview `frame.origin` from DSL relative values (in non-stack containers).

### Typography Mapping

- `fontSize` → `UIFont.systemFont(ofSize: <size>)` (custom only when registered)
- `fontWeight` 400/500/600/700 → `.regular/.medium/.semibold/.bold`
- `textAlign` → `NSTextAlignment.left/.center/.right`

### Placeholder Rules (CRITICAL)

- Long text: assign via a string literal `label.text = "T3|1:2"` then call `applyDesign` with `targetLang: "swift"`.
- Icons: asset images only; no inline SVG strings.

### Image & Asset Handling

1. Network URL fills → `Assets.xcassets/<name>.imageset` （补齐 Contents.json，核实后再引用）.
2. Gradients → `CAGradientLayer` or shape layers; no CSS.
3. Dashed borders → `CAShapeLayer` strokes if the design requires exact dashes.

---

## Component Development Workflow

### 1. Component Analysis

- Identify controller/view split: screen → `UIViewController`; reusable parts → `UIView` subclasses.
- Extract colors, sizes, fonts, images from DSL; identify scroll views and lists (`UITableView`/`UICollectionView` only when the design clearly implies a list).

### 2. Architecture Confirmation (BREAK POINT)

Present the view hierarchy + layout strategy (stack vs frames) + asset list; only proceed after approval.

### 3. Component Development

- One screen = one view-controller file; reusable subviews extracted.
- Safe area: layout against `safeAreaLayoutGuide`; replicate designed status-bar content visually without hardcoding bar heights.

### 4. Validation Checklist

- [ ] Constraints/frames render without warnings
- [ ] Colors/sizes/fonts match DSL exactly
- [ ] Images display from `Assets.xcassets`
- [ ] No CSS strings; no hand-written path data
- [ ] Placeholder texts replaced via applyDesign (swift)
- [ ] Interactive states visually distinct
