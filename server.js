const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static('public'));

const ROOM_TTL_MS = 4 * 60 * 60 * 1000; // 4 horas
const rooms = {};

function clearRoomTimer(room) {
  if (room && room.expiresAtTimer) {
    clearTimeout(room.expiresAtTimer);
    room.expiresAtTimer = null;
  }
}

function touchRoom(roomKey, room) {
  if (!roomKey || !room) return;
  clearRoomTimer(room);

  room.lastActivityAt = Date.now();
  room.expiresAt = room.lastActivityAt + ROOM_TTL_MS;

  room.expiresAtTimer = setTimeout(() => {
    const currentRoom = rooms[roomKey];
    if (!currentRoom) return;

    io.to(roomKey).emit('room_expired', {
      message: 'La sala ha caducado tras 4 horas de inactividad.'
    });

    io.in(roomKey).socketsLeave(roomKey);
    delete rooms[roomKey];
    console.log(`Sala expirada y eliminada por inactividad (4h): ${roomKey}`);
  }, ROOM_TTL_MS);

  if (room.expiresAtTimer.unref) {
    room.expiresAtTimer.unref();
  }
}

const dbPath = path.join(__dirname, 'villanos_y_planes');
let presetDatabase = {};

function loadDatabase() {
  try {
    const targetPath = fs.existsSync(dbPath) ? dbPath : path.join(__dirname, 'villanos_y_planes.json');

    if (fs.existsSync(targetPath)) {
      const rawData = fs.readFileSync(targetPath, 'utf8');
      const cards = JSON.parse(rawData);

      presetDatabase = {};
      const sets = {};

      cards.forEach(card => {
        if (!card.set_code) return;

        let code = card.set_code.toLowerCase().trim();

        if (['wrecker', 'thunderball', 'piledriver', 'bulldozer'].includes(code)) {
          code = 'wrecking_crew';
        }

        if (!sets[code]) sets[code] = { set_code: code, villainsMap: new Map(), villainsListRaw: [], schemesList: [] };

        const tipo = (card.tipo_carta || card.type_code || '').toLowerCase();

        if (tipo.includes('villano') || tipo.includes('villain')) {
          const villainName = card.name ? card.name.trim() : 'Villano';
          sets[code].villainsListRaw.push(card);

          if (!sets[code].villainsMap.has(villainName)) {
            const healthMatch = card.health ? String(card.health).match(/\d+/) : null;
            const baseHp = healthMatch ? parseInt(healthMatch[0], 10) : (parseInt(card.health, 10) || 10);

            sets[code].villainsMap.set(villainName, {
              name: villainName,
              baseHp: baseHp
            });
          }
        } 
        else if ((tipo.includes('plan principal') || tipo.includes('main_scheme'))) {
          sets[code].schemesList.push(card);
        }
      });

      const parseNumeric = (val, fallback) => {
        if (val === undefined || val === null) return fallback;
        const match = String(val).match(/\d+/);
        return match ? parseInt(match[0], 10) : fallback;
      };

      Object.values(sets).forEach(set => {
        const villainsList = Array.from(set.villainsMap.values());

        if (villainsList.length > 0) {
          const schemes = set.schemesList || [];

          const hasValidThreat = (s) => {
            const max = String(s.threat_maxima || '');
            const base = String(s.base_threat || '');
            const esc = String(s.escalation_threat || '');
            return base.match(/\d+/) || esc.match(/\d+/) || max.match(/\d+/) || max.includes('-1');
          };

          let validScheme = null;

          for (let stageNum = 1; stageNum <= 5; stageNum++) {
            const candidate = schemes.find(s => {
              const stageStr = String(s.stage || s.stage_code || '').toUpperCase();
              return stageStr === `${stageNum}A` || stageStr === `${stageNum}` || stageStr === `${stageNum}B`;
            });
            if (candidate && hasValidThreat(candidate)) {
              validScheme = candidate;
              break;
            }
          }

          if (!validScheme) {
            validScheme = schemes.find(s => hasValidThreat(s));
          }

          if (!validScheme) {
            validScheme = schemes.find(s => String(s.stage || '').toUpperCase().includes('A')) || schemes[0] || {};
          }

          const mainScheme = validScheme;

          const rawBaseThreat = mainScheme.base_threat !== undefined 
            ? mainScheme.base_threat 
            : (mainScheme.threat !== undefined ? mainScheme.threat : mainScheme.starting_threat);
          const threatBase = parseNumeric(rawBaseThreat, 1);

          const isApocalypse = set.set_code === 'apocalypse';
          let threatMax = 7;

          if (isApocalypse && villainsList[0]) {
            threatMax = villainsList[0].baseHp;
          } else {
            let rawThreshold = undefined;
            const possibleThresholdKeys = [
              'threat_maxima', 'escalation_threat', 'base_threat_fixed', 
              'threat_fixed', 'max_threat', 'target', 'target_base', 
              'threshold', 'fixed_threat', 'threat_star', 'threat_target'
            ];

            for (const key of possibleThresholdKeys) {
              if (mainScheme[key] !== undefined && mainScheme[key] !== null && String(mainScheme[key]).match(/\d+/)) {
                rawThreshold = mainScheme[key];
                break;
              }
            }

            if (rawThreshold === undefined) {
              const dynamicKey = Object.keys(mainScheme).find(k => {
                const lower = k.toLowerCase();
                return lower.includes('max') || lower.includes('target') || lower.includes('threshold') || lower.includes('limite');
              });
              if (dynamicKey) {
                rawThreshold = mainScheme[dynamicKey];
              }
            }

            const matchThreshold = rawThreshold !== undefined ? String(rawThreshold).match(/\d+/) : null;
            threatMax = matchThreshold ? parseInt(matchThreshold[0], 10) : 7;
          }

          presetDatabase[set.set_code] = {
            key: set.set_code,
            villainName: villainsList[0].name,
            villainsList: villainsList,
            rawVillains: set.villainsListRaw, 
            rawSchemes: set.schemesList,      
            isFixedTotalThreat: isApocalypse,
            isMansionAttack: set.set_code === 'mansion_attack',
            mainScheme: {
              name: mainScheme.name || 'Plan Principal',
              stage: mainScheme.stage || mainScheme.stage_code || '1A',
              baseThreat: threatBase,
              baseThreshold: threatMax
            }
          };
        }
      });

      console.log(`Base de datos cargada: ${Object.keys(presetDatabase).length} escenarios estructurados.`);
    }
  } catch (e) {
    console.error('Error cargando villanos_y_planes:', e);
  }
}
loadDatabase();

function normalizeGame(game) {
  return game === 'arkham' ? 'arkham' : 'marvel';
}

function getRoomKey(roomCode, game) {
  const cleanCode = String(roomCode || '').trim().toUpperCase();
  const cleanGame = normalizeGame(game);
  return `${cleanGame.toUpperCase()}:${cleanCode}`;
}

function createRoomState(hostSocketId, game = 'marvel', roomCode = '') {
  const normalizedGame = normalizeGame(game);

  if (normalizedGame === 'arkham') {
    return {
      hostId: hostSocketId,
      roomCode: roomCode,
      game: 'arkham',
      players: 1,
      arkham: {
        clues: 0,
        baseClues: 2,
        doom: 0,
        doomThreshold: 6
      },
      expiresAtTimer: null,
      lastActivityAt: Date.now(),
      expiresAt: Date.now() + ROOM_TTL_MS
    };
  }

  return {
    hostId: hostSocketId,
    roomCode: roomCode,
    game: 'marvel',
    selectedVillain: null,
    players: 1,
    schemes: [{ name: 'Plan Principal', stage: '', baseThreat: 1, baseThreshold: 7, current: 1 }],
    villains: [{ id: 'v1', name: 'Seleccionar Villano', baseHp: 10, hp: 10 }],
    usedMansionSchemes: [],
    sideSchemes: [],
    heroes: [],
    expiresAtTimer: null,
    lastActivityAt: Date.now(),
    expiresAt: Date.now() + ROOM_TTL_MS
  };
}

io.on('connection', (socket) => {

  socket.on('join_room', ({ roomCode, game }) => {
    const cleanCode = roomCode ? String(roomCode).trim().toUpperCase() : '';
    if (!cleanCode) return;

    const requestedGame = normalizeGame(game);
    const roomKey = getRoomKey(cleanCode, requestedGame);

    if (socket.roomKey) socket.leave(socket.roomKey);

    socket.join(roomKey);
    socket.roomKey = roomKey;
    socket.roomCode = cleanCode;

    let isHost = false;

    if (!rooms[roomKey]) {
      rooms[roomKey] = createRoomState(socket.id, requestedGame, cleanCode);
      isHost = true;
    } else if (rooms[roomKey].hostId === socket.id) {
      isHost = true;
    }

    const room = rooms[roomKey];
    room.game = requestedGame;
    room.roomCode = cleanCode;

    if (room.game === 'marvel') {
      if (!room.schemes) room.schemes = [{ name: 'Plan Principal', stage: '', baseThreat: 1, baseThreshold: 7, current: 1 }];
      if (!room.villains) room.villains = [{ id: 'v1', name: 'Seleccionar Villano', baseHp: 10, hp: 10 }];
    } else if (room.game === 'arkham') {
      if (!room.arkham) {
        room.arkham = { clues: 0, baseClues: 2, doom: 0, doomThreshold: 6 };
      } else {
        if (room.arkham.baseClues === undefined) room.arkham.baseClues = 2;
        if (room.arkham.doomThreshold === undefined) room.arkham.doomThreshold = 6;
      }
    }

    touchRoom(roomKey, room);

    socket.emit('init_session', { 
      isHost: isHost,
      game: room.game,
      database: (isHost && room.game === 'marvel') ? Object.values(presetDatabase) : [] 
    });

    io.to(roomKey).emit('update_room', room);
  });

  socket.on('select_preset', ({ presetKey }) => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;

    const room = rooms[roomKey];
    if (room.game !== 'marvel') return;

    if (room.hostId !== socket.id) {
      return socket.emit('error_message', 'Solo el anfitrión de la sala puede seleccionar el villano.');
    }

    const preset = presetDatabase[presetKey];
    if (!preset) return;

    room.selectedVillain = presetKey;
    room.usedMansionSchemes = [];
    const playerCount = room.players || 1;

    room.villains = preset.villainsList.map((v, index) => {
      const firstCard = (preset.rawVillains || []).find(card => {
        const cName = (card.name || '').toLowerCase();
        const vName = v.name.toLowerCase();
        const cStage = String(card.stage || card.stage_code || 'I').toUpperCase();
        return cName.includes(vName) && (cStage === 'I' || cStage === '1' || cStage === '1A' || cStage === 'A');
      }) || preset.rawVillains.find(card => {
        const cName = (card.name || '').toLowerCase();
        const vName = v.name.toLowerCase();
        return cName.includes(vName);
      }) || v;

      const healthMatch = firstCard.health ? String(firstCard.health).match(/\d+/) : null;
      const baseHp = healthMatch ? parseInt(healthMatch[0], 10) : (firstCard.baseHp || 10);
      const stage = firstCard.stage || firstCard.stage_code || 'I';

      return {
        id: `v_${index}_${Date.now()}`,
        name: firstCard.name || v.name,
        stage: stage,
        baseHp: baseHp,
        hp: baseHp * playerCount
      };
    });

    let finalThreshold = preset.mainScheme.baseThreshold;
    if (preset.isFixedTotalThreat && room.villains[0]) {
      finalThreshold = room.villains[0].baseHp;
    }

    room.schemes = [{
      name: preset.mainScheme.name,
      stage: preset.mainScheme.stage || '1A',
      baseThreat: preset.mainScheme.baseThreat,
      baseThreshold: finalThreshold,
      current: preset.mainScheme.baseThreat * playerCount
    }];

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', room);
  });

  socket.on('update_players', ({
