# 🎨 ArtSpace

**Le réseau social des artistes, sans serveur, sans algorithme, sans pub.**

Tu es photographe, dessinateur, musicien, vidéaste ? ArtSpace est ton Myspace moderne :
un profil vivant, tes créations publiées en un clic, des échanges directs avec ta communauté —
et un système de réputation communautaire qui met en avant les vrais talents et écarte les profils toxiques.

✨ **Zéro euro de serveur** : tes données restent sur ton appareil, la synchro se fait **directement entre les membres** (pair-à-pair). Le site tient sur un hébergement statique gratuit.

📱 **Mobile first** : pensé pour le téléphone, installable comme une appli (PWA).

## Ce que tu peux faire

- 🎭 **Créer ton profil d'artiste** (pseudo, bio, domaine) — local, à toi
- 🖼️ **Publier tes créations** : photos, dessins, musiques, vidéos, textes — répliquées à ta communauté
- 💬 **Discuter en direct** avec les autres artistes, sans intermédiaire
- 🗳️ **Voter et être voté** : rangs de confiance en spectre (infrarouge → ultraviolet), sanctions graduées contre les profils abusifs, modération communautaire transparente
- 📜 **Une charte claire** : sexisme, racisme, homophobie, haine = zéro tolérance

## Fonctionnement

Aucune inscription, aucun serveur central : ouvre le site, deux appareils se retrouvent automatiquement et échangent en direct (WebRTC). Tes créations restent sur ta machine et voyagent uniquement vers les pairs connectés.

Hébergé gratuitement sur GitHub Pages : **https://yglsan2.github.io/artspace/**

## Pour les développeurs

Architecture en couches (P2P → profil → créations → messages → modération → API serveur optionnelle).
Stack : HTML/CSS/JS vanilla + IndexedDB + WebTorrent (WebRTC), zéro build.
Serveur Django/DRF prévu en couche optionnelle (recherche globale, médias lourds) avec la même API.

Code réutilisé sous licence libre : WebTorrent (MIT).
