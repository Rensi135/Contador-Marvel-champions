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

function serializeRoom(room) {
  if (!room) return null;
  const { expiresAtTimer, ...cleanRoom } = room;
  return cleanRoom;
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

    io.to(roomKey).emit('update_room', serializeRoom(room));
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
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  socket.on('update_players', ({ players }) => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;

    const room = rooms[roomKey];
    const newCount = Math.max(1, parseInt(players, 10) || 1);
    room.players = newCount;

    if (room.game === 'marvel' && room.villains) {
      room.villains.forEach(v => {
        v.hp = (v.baseHp || 10) * newCount;
      });
    }

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  socket.on('update_arkham_state', ({ target, delta, value }) => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;

    const room = rooms[roomKey];
    if (room.game !== 'arkham') return;
    if (!room.arkham) room.arkham = { clues: 0, baseClues: 2, doom: 0, doomThreshold: 6 };

    const validTargets = ['clues', 'baseClues', 'doom', 'doomThreshold'];
    if (!validTargets.includes(target)) return;

    const currentVal = Number(room.arkham[target]) || 0;

    if (typeof value === 'number' && !Number.isNaN(value)) {
      room.arkham[target] = Math.max(0, Math.floor(value));
    } else if (typeof delta === 'number' && !Number.isNaN(delta)) {
      room.arkham[target] = Math.max(0, currentVal + delta);
    }

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  // AVANCE DE ETAPA DINÁMICO Y ESCALABLE PARA PLANES
  socket.on('next_scheme_stage', () => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    if (room.game !== 'marvel') return;

    const preset = presetDatabase[room.selectedVillain];
    if (!preset || !preset.rawSchemes) return;

    const parseNumeric = (val, fallback) => {
      if (val === undefined || val === null) return fallback;
      const match = String(val).match(/\d+/);
      return match ? parseInt(match[0], 10) : fallback;
    };

    const getNextSchemeStage = (current) => {
      const cur = String(current || '1A').trim().toUpperCase();
      
      if (preset.isMansionAttack) {
        return '2B';
      }

      const matchNumLetter = cur.match(/^(\d+)([A-Z])$/);
      if (matchNumLetter) {
        const num = matchNumLetter[1];
        const letter = matchNumLetter[2];
        if (letter === 'A') return `${num}B`;
        return `${parseInt(num, 10) + 1}A`;
      }
      if (/^[A-Z]$/.test(cur)) {
        return String.fromCharCode(cur.charCodeAt(0) + 1);
      }
      if (/^\d+$/.test(cur)) {
        return String(parseInt(cur, 10) + 1);
      }
      return cur;
    };

    room.schemes.forEach((scheme) => {
      const currentStage = String(scheme.stage || '1A').toUpperCase();
      const targetStage = getNextSchemeStage(currentStage);

      let nextCard = null;

      if (preset.isMansionAttack) {
        const available2BCards = preset.rawSchemes.filter(s => {
          const sStage = String(s.stage || s.stage_code || '').toUpperCase();
          const cardName = s.name || '';
          return sStage === '2B' && !room.usedMansionSchemes.includes(cardName);
        });

        if (available2BCards.length > 0) {
          const randomIndex = Math.floor(Math.random() * available2BCards.length);
          nextCard = available2BCards[randomIndex];
          room.usedMansionSchemes.push(nextCard.name);
        } else {
          const all2BCards = preset.rawSchemes.filter(s => String(s.stage || s.stage_code || '').toUpperCase() === '2B');
          if (all2BCards.length > 0) {
            const randomIndex = Math.floor(Math.random() * all2BCards.length);
            nextCard = all2BCards[randomIndex];
            room.usedMansionSchemes = [nextCard.name];
          }
        }
      } else {
        nextCard = preset.rawSchemes.find(s => {
          const sStage = String(s.stage || s.stage_code || '').toUpperCase();
          return sStage === targetStage;
        });
      }

      if (!nextCard && preset.rawSchemes.length > 1) {
        const currentIndex = preset.rawSchemes.findIndex(s => String(s.stage || s.stage_code || '').toUpperCase() === currentStage);
        if (currentIndex !== -1 && currentIndex + 1 < preset.rawSchemes.length) {
          nextCard = preset.rawSchemes[currentIndex + 1];
        }
      }

      if (nextCard) {
        const foundStage = String(nextCard.stage || nextCard.stage_code || targetStage).toUpperCase();
        scheme.name = nextCard.name || scheme.name;
        scheme.stage = foundStage;
        if (nextCard.base_threat !== undefined) scheme.baseThreat = parseNumeric(nextCard.base_threat, scheme.baseThreat);
        
        if (preset.isFixedTotalThreat && room.villains[0]) {
          scheme.baseThreshold = room.villains[0].baseHp;
        } else {
          const rawTh = nextCard.threat_maxima || nextCard.threshold;
          const matchTh = rawTh !== undefined ? String(rawTh).match(/\d+/) : null;
          if (matchTh) {
            scheme.baseThreshold = parseInt(matchTh[0], 10);
          }
        }
        
        scheme.current = scheme.baseThreat * (room.players || 1);
      }
    });

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  // AVANCE DE ETAPA DINÁMICO Y ESCALABLE PARA VILLANOS (ROMANOS Y LETRAS)
  socket.on('next_villain_stage', () => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    if (room.game !== 'marvel') return;

    const preset = presetDatabase[room.selectedVillain];
    if (!preset || !preset.rawVillains) return;
    const playerCount = room.players || 1;

    const romanToInt = (str) => {
      const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
      let result = 0;
      const s = str.toUpperCase();
      for (let i = 0; i < s.length; i++) {
        const curr = map[s[i]];
        const next = map[s[i + 1]];
        if (next && curr < next) {
          result += next - curr;
          i++;
        } else {
          result += curr;
        }
      }
      return isNaN(result) ? 0 : result;
    };

    const intToRoman = (num) => {
      const lookup = { M: 1000, CM: 900, D: 500, CD: 400, C: 100, XC: 90, L: 50, XL: 40, X: 10, IX: 9, V: 5, IV: 4, I: 1 };
      let roman = '';
      for (const i in lookup) {
        while (num >= lookup[i]) {
          roman += i;
          num -= lookup[i];
        }
      }
      return roman;
    };

    const getNextVillainStage = (current) => {
      const cur = String(current || 'I').trim().toUpperCase();
      if (/^[IVXLCDM]+$/.test(cur)) {
        const nextInt = romanToInt(cur) + 1;
        return intToRoman(nextInt);
      }
      if (/^[A-Z]$/.test(cur)) {
        return String.fromCharCode(cur.charCodeAt(0) + 1);
      }
      if (/^\d+$/.test(cur)) {
        return String(parseInt(cur, 10) + 1);
      }
      return 'II';
    };

    room.villains.forEach((villain) => {
      const currentStage = String(villain.stage || 'I').toUpperCase();
      const targetStage = getNextVillainStage(currentStage);

      const nextCard = preset.rawVillains.find(v => {
        const vStage = String(v.stage || v.stage_code || '').toUpperCase();
        const curBaseName = villain.name.replace(/\s*[I|V|X|A-Z|0-9]+$/i, '').trim().toLowerCase();
        const cardName = (v.name || '').toLowerCase();
        return (cardName.includes(curBaseName) || curBaseName.includes(cardName)) && vStage === targetStage;
      }) || preset.rawVillains.find(v => {
        const vStage = String(v.stage || v.stage_code || '').toUpperCase();
        return vStage === targetStage;
      });

      if (nextCard) {
        const healthMatch = nextCard.health ? String(nextCard.health).match(/\d+/) : null;
        const newBaseHp = healthMatch ? parseInt(healthMatch[0], 10) : (parseInt(nextCard.health, 10) || villain.baseHp);
        const baseName = (nextCard.name || villain.name).replace(/\s*-\s*(Fase|Etapa)?\s*[I|V|X|A-Z|0-9]+/i, '').replace(/\s*[I|V|X|A-Z|0-9]+$/, '').trim();

        villain.name = baseName;
        villain.stage = targetStage;
        villain.baseHp = newBaseHp;
        villain.hp = newBaseHp * playerCount;

        if (preset.isFixedTotalThreat && room.schemes[0]) {
          room.schemes[0].baseThreshold = newBaseHp;
        }
      }
    });

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  socket.on('update_scheme', (data) => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;

    const room = rooms[roomKey];
    if (room.game !== 'marvel') return;
    if (!room.schemes) room.schemes = [];
    const { action, index, delta, name, baseThreat, baseThreshold } = data;

    switch (action) {
      case 'change_threat':
        if (room.schemes[index]) {
          room.schemes[index].current = Math.max(0, (room.schemes[index].current || 0) + delta);
        }
        break;
      case 'change_base_threat':
        if (room.schemes[index]) {
          room.schemes[index].baseThreat = Math.max(1, baseThreat);
        }
        break;
      case 'change_threshold':
        if (room.schemes[index]) {
          room.schemes[index].baseThreshold = Math.max(1, baseThreshold);
        }
        break;
      case 'change_name':
        if (room.schemes[index]) {
          room.schemes[index].name = name;
        }
        break;
      case 'add':
        room.schemes.push({
          name: 'Plan Principal',
          stage: '',
          baseThreat: 1,
          baseThreshold: 7,
          current: 1 * (room.players || 1)
        });
        break;
      case 'remove':
        if (room.schemes.length > 1 && index >= 0 && index < room.schemes.length) {
          room.schemes.splice(index, 1);
        }
        break;
    }

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  socket.on('update_villain', (data) => {
    const roomKey = socket.roomKey;
    if (!roomKey || !rooms[roomKey]) return;

    const room = rooms[roomKey];
    if (room.game !== 'marvel') return;
    if (!room.villains) room.villains = [];
    const { action, index, delta, name, baseHp } = data;

    switch (action) {
      case 'change_hp':
        if (room.villains[index]) {
          room.villains[index].hp = Math.max(0, room.villains[index].hp + delta);
        }
        break;

      case 'change_base_hp':
        if (room.villains[index]) {
          const newBase = Math.max(1, parseInt(baseHp) || 1);
          room.villains[index].baseHp = newBase;
          room.villains[index].hp = newBase * (room.players || 1);
        }
        break;

      case 'change_name':
        if (room.villains[index]) {
          room.villains[index].name = name;
        }
        break;

      case 'add':
        const newIdx = room.villains.length + 1;
        const defaultBase = 10;
        room.villains.push({
          id: `v_${Date.now()}`,
          name: `Esbirro / Villano ${newIdx}`,
          baseHp: defaultBase,
          hp: defaultBase * (room.players || 1)
        });
        break;

      case 'remove':
        if (room.villains.length > 1 && index >= 0 && index < room.villains.length) {
          room.villains.splice(index, 1);
        }
        break;
    }

    touchRoom(roomKey, room);
    io.to(roomKey).emit('update_room', serializeRoom(room));
  });

  socket.on('disconnect', () => {
    const roomKey = socket.roomKey;
    if (roomKey && rooms[roomKey] && rooms[roomKey].hostId === socket.id) {
      const clients = io.sockets.adapter.rooms.get(roomKey);
      if (clients && clients.size > 0) {
        const newHostId = Array.from(clients)[0];
        rooms[roomKey].hostId = newHostId;
        io.to(newHostId).emit('init_session', { 
          isHost: true, 
          game: rooms[roomKey].game,
          database: rooms[roomKey].game === 'marvel' ? Object.values(presetDatabase) : [] 
        });
      } else {
        clearRoomTimer(rooms[roomKey]);
        delete rooms[roomKey];
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Servidor iniciado en puerto ${PORT}`));
