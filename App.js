const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  globalShortcut,
  dialog,
} = require("electron");
const path = require("path");
const fs = require("fs");
const SpotifyWebApi = require("spotify-web-api-node");
const { StaticAuthProvider } = require("@twurple/auth");
const { ApiClient } = require("@twurple/api");
const { ChatClient } = require("@twurple/chat");
const { EventSubWsListener } = require("@twurple/eventsub-ws");
const express = require("express");
// NEW: Import autoUpdater
const { autoUpdater } = require("electron-updater");

let mainWindow, spotifyApi, twitchListener, chatClient;
let currentTrackData = {
  name: "",
  artist: "",
  image: "",
  progress: 0,
  duration: 0,
  active: false,
};

const CENTRAL_TWITCH_CLIENT_ID = "p2neodqo8v8gire4mgnmcazk7uy7it";
const CONFIG_PATH = path.join(app.getPath("userData"), "config.json");
const TWITCH_SCOPES = [
  "channel:read:redemptions",
  "chat:read",
  "chat:edit",
].join(" ");

// --- AUTO UPDATER LOGIC ---
function setupAutoUpdater() {
  if (!app.isPackaged) return; // Don't check during development

  autoUpdater.checkForUpdatesAndNotify();

  autoUpdater.on("update-available", () => {
    if (mainWindow)
      mainWindow.webContents.send(
        "log",
        "📥 Update found! Downloading in background...",
      );
  });

  autoUpdater.on("update-downloaded", () => {
    if (mainWindow) {
      mainWindow.webContents.send(
        "log",
        "✅ Update downloaded! Restarting in 5 seconds to apply...",
      );
      setTimeout(() => {
        autoUpdater.quitAndInstall();
      }, 5000);
    }
  });

  autoUpdater.on("error", (err) => {
    if (mainWindow)
      mainWindow.webContents.send("log", "❌ Update Error: " + err.message);
  });
}

async function ensureSpotifyToken() {
  if (!spotifyApi || !spotifyApi.getRefreshToken()) return false;
  try {
    const data = await spotifyApi.refreshAccessToken();
    spotifyApi.setAccessToken(data.body["access_token"]);
    return true;
  } catch (e) {
    return false;
  }
}

function startNowPlayingLoop() {
  if (global.nowPlayingInterval) clearInterval(global.nowPlayingInterval);
  global.nowPlayingInterval = setInterval(async () => {
    if (!spotifyApi || !spotifyApi.getAccessToken()) return;
    try {
      const data = await spotifyApi.getMyCurrentPlayingTrack();
      if (data.body && data.body.item) {
        const track = data.body.item;
        currentTrackData = {
          name: track.name,
          artist: track.artists[0].name,
          image: track.album.images[0].url,
          progress: data.body.progress_ms,
          duration: track.duration_ms,
          active: true,
        };
      } else {
        currentTrackData.active = false;
      }
      mainWindow.webContents.send("now-playing", currentTrackData);
    } catch (e) {
      if (e.statusCode === 401) await ensureSpotifyToken();
    }
  }, 1000);
}

const server = express();

server.get("/overlay", (req, res) => {
  res.send(`
    <html>
      <head>
        <style>
          body { margin: 0; padding: 10px; font-family: 'Segoe UI', sans-serif; overflow: hidden; color: white; }
          .card { display: flex; align-items: center; background: rgba(18, 18, 18, 0.9); border-radius: 12px; border-left: 5px solid #1DB954; width: 380px; padding: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.5); transition: opacity 0.8s, transform 0.8s; opacity: 0; transform: translateY(20px); }
          .card.visible { opacity: 1; transform: translateY(0); }
          img { width: 70px; height: 70px; border-radius: 6px; margin-right: 15px; background: #000; object-fit: cover; }
          .info { overflow: hidden; flex: 1; }
          .name { font-weight: bold; font-size: 1.1rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .artist { color: #1DB954; font-size: 0.95rem; margin-top: 2px; }
          .bar-bg { width: 100%; height: 4px; background: rgba(255, 255, 255, 0.1); margin-top: 8px; border-radius: 2px; }
          #bar { width: 0%; height: 100%; background: #1DB954; transition: width 0.5s linear; }
        </style>
      </head>
      <body>
        <div id="wrapper" class="card"><img id="img" src=""><div class="info"><div id="name" class="name"></div><div id="artist" class="artist"></div><div class="bar-bg"><div id="bar"></div></div></div></div>
        <script>
          async function update() {
            try {
              const r = await fetch('/overlay-data');
              const d = await r.json();
              const card = document.getElementById('wrapper');
              if (d.active && d.name) {
                document.getElementById('name').innerText = d.name;
                document.getElementById('artist').innerText = d.artist;
                document.getElementById('img').src = d.image || '';
                document.getElementById('bar').style.width = (d.progress / d.duration * 100) + "%";
                card.classList.add('visible');
              } else { card.classList.remove('visible'); }
            } catch(e) {}
          }
          setInterval(update, 1000);
        </script>
      </body>
    </html>`);
});

server.get("/overlay-data", (req, res) => res.json(currentTrackData));

server.get("/twitch-callback", (req, res) => {
  res.send(
    '<html><body><script>const h=window.location.hash.substring(1);const p=new URLSearchParams(h);const t=p.get("access_token");if(t)window.location.href="/save-twitch?token="+t;</script></body></html>',
  );
});

server.get("/save-twitch", (req, res) => {
  const token = req.query.token;
  if (token) {
    let config = fs.existsSync(CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(CONFIG_PATH))
      : {};
    config.t_token = token;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config));
    mainWindow.webContents.send("log", "✅ Twitch Linked!");
    initServices();
    res.send("<h1>Linked!</h1>");
  }
});

server.get("/callback", async (req, res) => {
  try {
    const data = await spotifyApi.authorizationCodeGrant(req.query.code);
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH));
    config.refresh_token = data.body["refresh_token"];
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config));
    spotifyApi.setAccessToken(data.body["access_token"]);
    spotifyApi.setRefreshToken(data.body["refresh_token"]);
    res.send("<h1>Spotify Linked!</h1>");
    startNowPlayingLoop();
  } catch (e) {
    res.send("Auth Error");
  }
});

server.listen(8888, "127.0.0.1");

async function initServices() {
  if (!fs.existsSync(CONFIG_PATH)) return;
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH));

  if (config.s_id && config.s_secret) {
    spotifyApi = new SpotifyWebApi({
      clientId: config.s_id,
      clientSecret: config.s_secret,
      redirectUri: "http://127.0.0.1:8888/callback",
    });
    if (config.refresh_token) {
      spotifyApi.setRefreshToken(config.refresh_token);
      await ensureSpotifyToken();
      startNowPlayingLoop();
    }
  }

  if (config.t_token) {
    try {
      if (twitchListener) await twitchListener.stop();
      const userRes = await fetch("https://api.twitch.tv/helix/users", {
        headers: {
          Authorization: "Bearer " + config.t_token,
          "Client-Id": CENTRAL_TWITCH_CLIENT_ID,
        },
      });
      const userData = await userRes.json();
      const twitchUser = userData.data[0];
      const authProvider = new StaticAuthProvider(
        CENTRAL_TWITCH_CLIENT_ID,
        config.t_token,
      );
      const apiClient = new ApiClient({ authProvider });
      chatClient = new ChatClient({
        authProvider,
        channels: [twitchUser.display_name],
      });
      await chatClient.connect();
      twitchListener = new EventSubWsListener({ apiClient });
      await twitchListener.start();
      twitchListener.onChannelRedemptionAdd(twitchUser.id, (e) => {
        if (e.rewardTitle.toLowerCase().includes("song"))
          processRequest(e.input, e.userDisplayName, twitchUser.display_name);
      });
      mainWindow.webContents.send(
        "status",
        "Connected to " + twitchUser.display_name + " 🟢",
      );
    } catch (e) {
      mainWindow.webContents.send("status", "Twitch Error ❌");
    }
  }
}

ipcMain.on("open-twitch-auth", () =>
  shell.openExternal(
    "https://id.twitch.tv/oauth2/authorize?client_id=" +
      CENTRAL_TWITCH_CLIENT_ID +
      "&redirect_uri=http://localhost:8888/twitch-callback&response_type=token&scope=" +
      encodeURIComponent(TWITCH_SCOPES) +
      "&force_verify=true",
  ),
);

ipcMain.on("open-spotify-auth", (event, id) => {
  if (!id) return;
  const scopes = encodeURIComponent(
    "user-modify-playback-state user-read-currently-playing user-read-playback-state",
  );
  shell.openExternal(
    "https://accounts.spotify.com/authorize?client_id=" +
      id +
      "&response_type=code&redirect_uri=http://127.0.0.1:8888/callback&scope=" +
      scopes,
  );
});

ipcMain.on("save-only", (event, config) => {
  const oldConfig = fs.existsSync(CONFIG_PATH)
    ? JSON.parse(fs.readFileSync(CONFIG_PATH))
    : {};
  fs.writeFileSync(
    CONFIG_PATH,
    JSON.stringify(Object.assign(oldConfig, config)),
  );
  mainWindow.webContents.send("status", "Settings Saved! ✅");
  initServices();
});

async function processRequest(query, user, channel) {
  if (!query) return;
  await ensureSpotifyToken();

  try {
    let trackUri = "";
    let trackName = "";

    if (query.includes("http://googleusercontent.com/spotify.com/5")) {
      const trackId = query.split("track/")[1].split("?")[0];
      const trackData = await spotifyApi.getTrack(trackId);
      trackUri = trackData.body.uri;
      trackName = trackData.body.name;
    } else {
      const searchRes = await spotifyApi.searchTracks(query, { limit: 1 });
      if (searchRes.body.tracks.items.length > 0) {
        const bestMatch = searchRes.body.tracks.items[0];
        trackUri = bestMatch.uri;
        trackName = bestMatch.name;
      }
    }

    if (trackUri) {
      await spotifyApi.addToQueue(trackUri);
      mainWindow.webContents.send("log", `🎵 [${user}] added: ${trackName}`);
      if (chatClient)
        chatClient.say(
          channel,
          `@${user} -> "${trackName}" was added to the queue!`,
        );
    } else {
      mainWindow.webContents.send("log", `⚠️ Could not find song: ${query}`);
    }
  } catch (e) {
    mainWindow.webContents.send(
      "log",
      `⚠️ Spotify Request Error: ${e.message}`,
    );
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 480,
    height: 800,
    backgroundColor: "#121212",
    icon: path.join(__dirname, "assets/icon.png"),
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  mainWindow.loadFile("index.html");
  mainWindow.webContents.on("did-finish-load", () => {
    ipcMain.emit("request-config");
    setTimeout(initServices, 2000);
    // NEW: Check for updates when window opens
    setupAutoUpdater();
  });
}

ipcMain.on("request-config", () => {
  if (fs.existsSync(CONFIG_PATH)) {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH));
    mainWindow.webContents.send("load-config", config);
  }
});

app.whenReady().then(createWindow);
