# GeoBlob AR viewer

A phone viewer for printed geological maps. The QR code on a map sheet opens `ar/?p=packs/<name>/`; the phone
(Android, Chrome) recognises the printed map and shows the 3-D geological model on top of or under it.
Image tracking by [MindAR](https://github.com/hiukim/mind-ar-js) (MIT), rendering by [three.js](https://threejs.org) (MIT).

Demo sheets (print A4 landscape, colour, fit to page):

- [Glaciated valley aquifer](ar/packs/oneonta-valley/print.png) · [viewer](https://cl951.github.io/AR-geo3D/ar/?p=packs/oneonta-valley/)
- [Fold train from dip markers and contours](ar/packs/fold-train/print.png) · [viewer](https://cl951.github.io/AR-geo3D/ar/?p=packs/fold-train/)
