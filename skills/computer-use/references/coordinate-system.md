# Coordinate Systems and Multi-Monitor Scaling

Every mouse action (`click`, `move_mouse`, `drag`, `scroll`, `mouse_button`) accepts a `coordinateSpace` parameter so you never need to do manual DPI or scaling math.

## Supported Coordinate Spaces

| `coordinateSpace` | Range & Origin | When to Use |
| --- | --- | --- |
| `"screen"` _(default)_ | Physical virtual-desktop pixels (`virtualBounds.x .. x + width - 1`, `virtualBounds.y .. y + height - 1`). Secondary monitors left/above primary may have negative `x` or `y`. | When acting on physical coordinates returned by `inspect_ui`, `list_windows`, or `list_displays`. |
| `"screenshot"` | Image pixels (`0 .. imageWidth`, `0 .. imageHeight`) of the referenced `captureId` (or the latest screenshot). | When pointing to a pixel location directly in a scaled or cropped window/region screenshot. The server automatically adds `origin` and multiplies by `scaleX`/`scaleY`. |
| `"normalized"` | `0 .. 1000` on both X and Y relative to the referenced `captureId` (or latest screenshot, or full virtual desktop if no screenshot has been taken). | When clicking visually from a screenshot, especially with `annotate: "grid"` which draws labeled `100..900` guide lines. |

## Choosing the Best Capture Scope

1. **Active window (`scope: "active_window"`)** — Best default for operating an app. Keeps text crisp even on 4K or 32:9 ultrawide monitors.
2. **Specific window (`scope: "window"`, `hwnd: "0x..."`)** — Capture a visible non-foreground window by handle.
3. **Specific monitor (`scope: "display"`, `displayIndex: 0`)** — Useful on dual/triple monitor setups.
4. **Custom zoom region (`scope: "region"`, `region: { x, y, width, height }`)** — Zoom into dense toolbars, tiny icons, or spreadsheets at full 1:1 physical pixel fidelity.
5. **Full virtual screen (`scope: "screen"`)** — Best for getting an overview of all monitors, not for reading small text on ultrawide displays.

## Passing `captureId`

Every `screenshot` response includes a `captureId` (for example, `"cap_3"`). If you take multiple screenshots (e.g. a full-screen overview followed by a cropped window capture) and want to click based on an earlier screenshot, pass its explicit `captureId` alongside `coordinateSpace: "screenshot"` or `"normalized"`.
