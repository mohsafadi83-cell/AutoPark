{{flutter_js}}
{{flutter_build_config}}

// Load local CanvasKit (no external Google CDN required on company LAN)
// and skip legacy Flutter service worker registration so iOS Safari
// Add-to-Home-Screen icons always pick up the newest version immediately.
_flutter.loader.load({
  config: {
    canvasKitBaseUrl: "canvaskit/",
  },
});
