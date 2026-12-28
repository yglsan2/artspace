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

## Lancer le site avec Django (serveur principal)

Le site complet est servi par Django :

```bash
cd server
pip install -r requirements.txt
python manage.py migrate
python manage.py runserver   # → http://127.0.0.1:8000/  (front + API + médias)
```

En production : `gunicorn artspace_server.wsgi` derrière nginx, avec `DJANGO_DEBUG=0` et `DJANGO_SECRET_KEY`.

## Couche serveur optionnelle (L7) — gros médias & recherche globale

Le cœur d'ArtSpace est 100 % P2P (aucun serveur requis). Si tu veux héberger les **gros médias** (> 8 Mo) et une **recherche globale** inter-swarms, un petit serveur Django/DRF est fourni dans `server/` :

```bash
cd server
pip install -r requirements.txt
python manage.py migrate
python manage.py runserver  # ou gunicorn en production, derrière nginx
```

API : `POST /api/profiles/` (miroir de profil public), `POST /api/media/` (upload, sha256), `GET /api/media/list/`, `GET /api/search/?q=`, `GET /api/lobbies/`.
Côté client : renseigne l'« URL de l'API serveur » dans ton profil — les médias trop gros y sont uploadés automatiquement et la recherche affiche aussi les résultats du serveur.

## Mise en ligne (GitHub Pages)

Le front est statique : active **Settings → Pages → Deploy from a branch → main / (root)** sur le dépôt, puis ouvre `https://yglsan2.github.io/artspace/`.

## ☁️ Serveur de persistance gratuit et permanent (Cloudflare D1 + R2)

Le site fonctionne **entièrement sans serveur** (P2P + stockage local). Pour ajouter
**médias persistants, commentaires persistants, recherche globale et un miroir du fil** :

- **Gratuit et vraiment persistant** : Cloudflare Workers + D1 (SQLite, 5 Go, 5M lectures/jour)
  + R2 (10 Go de médias, **egress nul**). **Jamais endormi, jamais effacé**, pas de carte bancaire.
- Le code de l'API est dans `worker/` (`worker.js` + `wrangler.toml` + `schema.sql`) —
  même contrat d'API que le serveur Django de `server/`.

Déploiement en 3 commandes (gratuit, compte Cloudflare sans carte) :

```bash
cd worker
npx wrangler login                      # une seule fois
npx wrangler d1 create artspace-db       # copier le database_id dans wrangler.toml
npx wrangler d1 execute artspace-db --file=schema.sql
npx wrangler r2 bucket create artspace-media
npx wrangler deploy
```

Puis dans ArtSpace → réglages, colle l'URL du Worker (ex. `https://artspace-api.<ton-compte>.workers.dev`)
dans **« URL de l'API serveur »**. La topbar affiche ☁️ *serveur éveillé* (toujours le cas ici)
et resynchronise automatiquement le fil, les commentaires et les médias.

Alternative si tu préfères garder le Django existant : une VM **Oracle Cloud Always Free**
(2 OCPU / 12 Go RAM / 200 Go de disque, gratuit à vie — carte bancaire exigée à l'inscription)
en faisant tourner `server/` avec gunicorn + SQLite.
