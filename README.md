# 📸 Photo Roulette — Web App (Réseau Local)

Jeu **Photo Roulette** multijoueur jouable directement sur téléphone (iPhone / Android) via le navigateur, **sans aucune application à installer**, hébergé sur cet ordinateur en réseau local (Wi-Fi).

## Démarrer le serveur

```bash
npm start
```

Par défaut, le serveur écoute sur `0.0.0.0:3000` (modifiable via `PORT=8080 npm start`).
Au démarrage, il affiche dans le terminal :
- L'adresse locale à ouvrir sur les téléphones (ex. `http://192.168.x.x:3000`)
- Un **QR code scannable** directement avec l'appareil photo des téléphones

## Fonctionnalités

- **Choix libre des photos** : chaque joueur sélectionne autant de photos qu'il veut depuis sa galerie (en une ou plusieurs fois), avec aperçu et suppression individuelle avant la partie.
- **Compression automatique sur le téléphone** : redimensionne les photos avant envoi pour que même 100 photos s'envoient en quelques secondes sur le Wi-Fi local.
- **Anti-triche & vie privée** : impossible de voir les photos des autres avant la manche ; toutes les photos temporaires sont supprimées automatiquement à l'arrêt du serveur.
- **Tirage équitable** : par défaut, tous les joueurs passent à parts égales même si quelqu'un met beaucoup plus de photos qu'un autre (mode *Pur hasard* aussi disponible).
- **Mode Grand Écran (PC / TV)** : optionnel, permet d'afficher le QR code, les photos en grand et le classement sur l'ordinateur/TV pendant que tout le monde vote sur téléphone.
- **Reconnexion auto** : si un téléphone se verrouille ou rafraîchit la page, le joueur retrouve automatiquement sa place, ses photos et son score.
