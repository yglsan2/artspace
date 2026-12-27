# 🎨 ArtSpace — réseau social artistique hybride P2P

Myspace-like moderne pour artistes (photos, dessins, musiques, vidéos), **sans serveur central payant** :
front statique (GitHub Pages gratuit) + données local-first (IndexedDB) + sync pair-à-pair (WebTorrent/WebRTC, trackers publics gratuits). Django/DRF prévu en couche serveur optionnelle plus tard (même API).

## Architecture en couches

| Couche | Contenu | Statut |
|---|---|---|
| L1 Réseau P2P | découverte (lobby infoHash fixe) + connexions WebRTC + échange JSON | ✅ `js/app.js` |
| L2 Identité/profil | profil local IndexedDB, handle @xxxx | ✅ |
| L3 Créations | posts médias (local + répliqués aux pairs) | ✅ |
| L4 Messagerie | messages directs P2P | ✅ |
| L5 Communauté | votes/avis, rangs de confiance, signalements, file de modération | 🔲 |
| L6 Charte/modération | charte.html + bannissements validés par référents | 🟡 charte écrite |
| L7 Serveur optionnel | Django + DRF, même API, médias lourds | 🔲 plus tard |

## Code libre réutilisé
- **WebTorrent 1.9.7** (MIT) — `js/webtorrent.min.js` (P2P WebRTC + DHT)
- Trackers publics gratuits (openwebtorrent, btorrent, opentrackr)

## Lancer en local
Ouvrir `index.html` dans 2 onglets (ou 2 appareils) → les pairs se voient dans « Pairs connectés ».
Hébergement gratuit : GitHub Pages (repo public).

## Présentation
Grille « time block » responsive mobile-first (`css/style.css`), PWA (`manifest.webmanifest`).
