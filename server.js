const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static('public'));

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

const rooms = {};

function createRoomState(hostSocketId, game = 'marvel') {
  if (game === 'arkham') {
    return {
      hostId: hostSocketId,
      game: 'arkham',
      players: 1,
      agenda: { name: 'Plan 1a', stage: '1A', doom: 0, threshold: 6 },
      act: { name: 'Acto 1a', stage: '1A', clues: 0, threshold: 4 },
      chaosBag: [],
      investigators: []
    };
  }

  return {
    hostId: hostSocketId,
    game: 'marvel',
    selectedVillain: null,
    players: 1,
    schemes: [{ name: 'Plan Principal', stage: '', baseThreat: 1, baseThreshold: 7, current: 1 }],
    villains: [{ id: 'v1', name: 'Seleccionar Villano', baseHp: 10, hp: 10 }],
    usedMansionSchemes: [],
    sideSchemes: [],
    heroes: []
  };
}

io.on('connection', (socket) => {

  socket.on('join_room', ({ roomCode, game }) => {
    const requestedGame = game === 'arkham' ? 'arkham' : 'marvel';
    const defaultCode = requestedGame === 'arkham' ? 'ARKH' : 'MARV';
    const code = roomCode ? roomCode.toUpperCase() : defaultCode;
    if (socket.roomCode) socket.leave(socket.roomCode);
    
    socket.join(code);
    socket.roomCode = code;

    let isHost = false;

    if (!rooms[code]) {
      rooms[code] = createRoomState(socket.id, requestedGame);
      isHost = true;
    } else if (rooms[code].hostId === socket.id) {
      isHost = true;
    }

    const room = rooms[code];
    if (!room.game) room.game = requestedGame;
    
    if (room.game === 'marvel') {
      if (!room.schemes) room.schemes = [{ name: 'Plan Principal', stage: '', baseThreat: 1, baseThreshold: 7, current: 1 }];
      if (!room.villains) room.villains = [{ id: 'v1', name: 'Seleccionar Villano', baseHp: 10, hp: 10 }];
    }

    socket.emit('init_session', { 
      isHost: isHost,
      game: room
