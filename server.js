const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Candado de acceso general antes de cargar el juego
app.use((req, res, next) => {
  const archivosPublicos = ['/manifest.json', '/sw.js', '/icon-192.png', '/icon-512.png'];
  if (archivosPublicos.includes(req.path)) return next();
  const auth = req.headers.authorization;
  if (!auth) {
    res.set('WWW-Authenticate', 'Basic realm="Pocha Privada"');
    return res.status(401).send('Acceso restringido al grupo.');
  }
  const [user, pass] = Buffer.from(auth.split(' ')[1], 'base64').toString().split(':');
  if (user === 'pocha' && pass === '2026') return next();
  res.set('WWW-Authenticate', 'Basic realm="Pocha Privada"');
  return res.status(401).send('Contraseña incorrecta.');
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/cartas', express.static(path.join(__dirname, 'Cartas')));
app.use('/cartas', express.static(path.join(__dirname, 'public', 'Cartas')));
app.use('/cartas', express.static(path.join(__dirname, 'cartas')));

const PALOS = new Array('Oros', 'Copas', 'Espadas', 'Bastos');
const FUERZA = { 1: 14, 3: 13, 12: 12, 11: 11, 10: 10, 7: 7, 6: 6, 5: 5, 4: 4, 2: 2 };

let estado = {
  jugadores: new Array(),
  estructuraRondas: new Array(),
  indiceRonda: 0,
  fase: 'ESPERANDO',
  triunfo: null,
  mesa: new Array(),
  turnoIndex: 0,
  manoIndex: 0,
  manoInicial: 0,
  paloArrastre: null,
  dobleOros: false,
  dobleOrosSoloTodas: false
};

function crearBaraja(numJugadores) {
  let baraja = new Array();
  let valores = new Array(1, 2, 3, 4, 5, 6, 7, 10, 11, 12);

  for (let palo of PALOS) {
    for (let valor of valores) {
      if ((numJugadores === 6 || numJugadores === 7) && valor === 2) continue;
      if (numJugadores === 7 && valor === 4 && palo === 'Bastos') continue;

      baraja.push({ palo, valor, id: valor + '-' + palo });
    }
  }
  return baraja.sort(() => Math.random() - 0.5);
}

const CONFIG_DEFAULT = {
  unaCartaTodosMano: true,
  rondasTodas: ['NORMAL', 'ELIGE_MANO', 'SIN_PINTE'],
  dobleOros: false,
  dobleOrosSoloTodas: false
};

function generarEstructuraRondas(numJ, config = CONFIG_DEFAULT) {
  let rondas = [];
  let totalCartas = numJ === 6 ? 36 : (numJ === 7 ? 35 : 40);
  let maxCartas = Math.floor(totalCartas / numJ);

  const etiquetasModo = {
    'NORMAL': 'Con Pinte',
    'ELIGE_MANO': 'Elige Mano',
    'SIN_PINTE': 'Sin Pinte'
  };

  // 1. Subida: 1 carta
  if (config.unaCartaTodosMano) {
    for (let i = 0; i < numJ; i++) {
      rondas.push({ cartas: 1, modo: 'NORMAL', esTodas: false, desc: 'Subida 1 carta (Mano ' + (i + 1) + '/' + numJ + ')' });
    }
  } else {
    rondas.push({ cartas: 1, modo: 'NORMAL', esTodas: false, desc: 'Subida (1 carta)' });
  }

  // 2. Subida: de 2 hasta maxCartas - 1
  for (let c = 2; c < maxCartas; c++) {
    rondas.push({ cartas: c, modo: 'NORMAL', esTodas: false, desc: 'Subida (' + c + ' cartas)' });
  }

  // 3. Todas las cartas (1, 2 o 3 bloques)
  const modosTodas = (Array.isArray(config.rondasTodas) && config.rondasTodas.length > 0)
    ? config.rondasTodas.slice(0, 3)
    : CONFIG_DEFAULT.rondasTodas;

  modosTodas.forEach((modo, idxBloque) => {
    const modoValido = etiquetasModo[modo] ? modo : 'NORMAL';
    for (let i = 0; i < numJ; i++) {
      rondas.push({
        cartas: maxCartas,
        modo: modoValido,
        esTodas: true,
        desc: 'Todas (' + maxCartas + ') [Bloque ' + (idxBloque + 1) + ': ' + etiquetasModo[modoValido] + '] - Mano ' + (i + 1) + '/' + numJ
      });
    }
  });

  // 4. Bajada: de maxCartas - 1 hasta 2
  for (let c = maxCartas - 1; c >= 2; c--) {
    rondas.push({ cartas: c, modo: 'NORMAL', esTodas: false, desc: 'Bajada (' + c + ' cartas)' });
  }

  // 5. Bajada: 1 carta
  if (config.unaCartaTodosMano) {
    for (let i = 0; i < numJ; i++) {
      rondas.push({ cartas: 1, modo: 'NORMAL', esTodas: false, desc: 'Bajada 1 carta (Mano ' + (i + 1) + '/' + numJ + ')' });
    }
  } else {
    rondas.push({ cartas: 1, modo: 'NORMAL', esTodas: false, desc: 'Bajada (1 carta)' });
  }

  return rondas;
}

// Función auxiliar para saber si la ronda actual puntúa doble
function esRondaDoble() {
  if (!estado.dobleOros) return false;
  if (!estado.triunfo || estado.triunfo.palo !== 'Oros') return false;
  const rondaActual = estado.estructuraRondas.at(estado.indiceRonda);
  if (estado.dobleOrosSoloTodas && (!rondaActual || !rondaActual.esTodas)) {
    return false;
  }
  return true;
}

function iniciarRonda() {
  if (estado.indiceRonda >= estado.estructuraRondas.length) {
    estado.fase = 'FIN_PARTIDA';
    return actualizarTodos();
  }

  let numJ = estado.jugadores.length;
  let rondaActual = estado.estructuraRondas.at(estado.indiceRonda);
  let baraja = crearBaraja(numJ);

  estado.mesa = new Array();
  estado.paloArrastre = null;

  estado.jugadores.forEach(j => {
    j.mano = baraja.splice(0, rondaActual.cartas);
    j.apuesta = null;
    j.bazas = 0;
  });

  estado.manoIndex = (estado.manoInicial + estado.indiceRonda) % numJ;
  estado.turnoIndex = estado.manoIndex;

  if (rondaActual.modo === 'SIN_PINTE') {
    estado.triunfo = { palo: 'Ninguno', valor: 'Sin pinte' };
    estado.fase = 'APOSTANDO';
  } else if (rondaActual.modo === 'ELIGE_MANO') {
    estado.triunfo = null;
    estado.fase = 'ELIGIENDO_PINTE';
  } else {
    if (baraja.length > 0) {
      estado.triunfo = baraja.at(0);
    } else {
      let postreIndex = (estado.manoIndex + numJ - 1) % numJ;
      let manoPostre = estado.jugadores.at(postreIndex).mano;
      estado.triunfo = manoPostre.at(-1);
    }
    estado.fase = 'APOSTANDO';
  }
  actualizarTodos();
}

function resolverBaza() {
  if (estado.mesa.length === 0) return;

  let ganadora = estado.mesa.at(0);
  let paloTriunfo = estado.triunfo ? estado.triunfo.palo : 'Ninguno';

  for (let i = 1; i < estado.mesa.length; i++) {
    let actual = estado.mesa.at(i);
    let cActual = actual.carta;
    let cGanadora = ganadora.carta;

    if (paloTriunfo !== 'Ninguno' && cActual.palo === paloTriunfo && cGanadora.palo !== paloTriunfo) {
      ganadora = actual;
    } else if (cActual.palo === cGanadora.palo && FUERZA[cActual.valor] > FUERZA[cGanadora.valor]) {
      ganadora = actual;
    }
  }

  let jugadorGanador = estado.jugadores.find(j => j.nombre === ganadora.nombre);
  if (jugadorGanador) jugadorGanador.bazas++;

  estado.turnoIndex = estado.jugadores.findIndex(j => j.nombre === ganadora.nombre);
  if (estado.turnoIndex === -1) estado.turnoIndex = 0;
  estado.mesa = new Array();
  estado.paloArrastre = null;

  if (estado.jugadores.length > 0 && estado.jugadores[0].mano.length === 0) {
    const multiplicador = esRondaDoble() ? 2 : 1;

    estado.jugadores.forEach(j => {
      let puntosRonda = 0;
      if (j.apuesta === j.bazas) {
        puntosRonda = 10 + (j.bazas * 5);
      } else {
        puntosRonda = -Math.abs(j.apuesta - j.bazas) * 5;
      }
      j.puntos += puntosRonda * multiplicador;
    });

    estado.indiceRonda++;
    estado.fase = estado.indiceRonda >= estado.estructuraRondas.length ? 'FIN_PARTIDA' : 'FIN_RONDA';
  } else {
    estado.fase = 'JUGANDO';
  }
  actualizarTodos();
}

function actualizarTodos() {
  let rondaInfo = estado.estructuraRondas.at(estado.indiceRonda) || { cartas: 0, desc: 'Partida Terminada', modo: '' };

  let bazaProhibida = null;
  if (estado.fase === 'APOSTANDO') {
    let apuestasHechas = estado.jugadores.filter(j => j.apuesta !== null);
    if (apuestasHechas.length === estado.jugadores.length - 1) {
      let sumaActual = apuestasHechas.reduce((acc, j) => acc + j.apuesta, 0);
      let prohibida = rondaInfo.cartas - sumaActual;
      if (prohibida >= 0 && prohibida <= rondaInfo.cartas) {
        bazaProhibida = prohibida;
      }
    }
  }

  const rondaDobleActiva = esRondaDoble();

  estado.jugadores.forEach((j, idx) => {
    io.to(j.id).emit('estado', {
      fase: estado.fase,
      rondaNum: estado.indiceRonda + 1,
      totalRondas: estado.estructuraRondas.length,
      rondaDesc: rondaInfo.desc,
      maxCartas: rondaInfo.cartas,
      triunfo: estado.triunfo,
      esDoble: rondaDobleActiva,
      dobleOros: estado.dobleOros,
      dobleOrosSoloTodas: estado.dobleOrosSoloTodas,
      mesa: estado.mesa,
      turnoIndex: estado.turnoIndex,
      manoIndex: estado.manoIndex,
      miId: j.id,
      esAnfitrion: idx === 0,
      esMiTurno: idx === estado.turnoIndex,
      bazaProhibida: (idx === estado.turnoIndex) ? bazaProhibida : null,

      jugadores: estado.jugadores.map(p => ({
        id: p.id,
        nombre: p.nombre,
        apuesta: p.apuesta,
        bazas: p.bazas,
        puntos: p.puntos,
        mano: p.id === j.id ? p.mano : new Array()
      }))
    });
  });
}

io.on('connection', (socket) => {
  socket.on('unirse', (nombre) => {
    const nombreLimpio = String(nombre || '').trim();
    if (!nombreLimpio) return;

    if (estado.fase !== 'ESPERANDO') {
      let existente = estado.jugadores.find(j => j.nombre.toLowerCase() === nombreLimpio.toLowerCase());
      if (existente) {
        existente.id = socket.id;
        existente.desconectado = false;
        return actualizarTodos();
      }
      return socket.emit('errorMsg', 'Partida ya empezada');
    }

    if (estado.jugadores.length >= 8) return socket.emit('errorMsg', 'Mesa llena (máx. 8)');
    if (estado.jugadores.some(j => j.nombre.toLowerCase() === nombreLimpio.toLowerCase())) {
      return socket.emit('errorMsg', 'Ese nombre ya está en la mesa');
    }

    estado.jugadores.push({ id: socket.id, nombre: nombreLimpio, mano: [], apuesta: null, bazas: 0, puntos: 0, desconectado: false });
    actualizarTodos();
  });

  socket.on('empezarPartida', (config = {}) => {
    if (estado.jugadores.length < 4) return socket.emit('errorMsg', 'Se necesitan de 4 a 8 jugadores para empezar.');   
    estado.dobleOros = Boolean(config.dobleOros);
    estado.dobleOrosSoloTodas = Boolean(config.dobleOros) && Boolean(config.dobleOrosSoloTodas);
    estado.estructuraRondas = generarEstructuraRondas(estado.jugadores.length, config);
    estado.indiceRonda = 0;
    estado.manoInicial = Math.floor(Math.random() * estado.jugadores.length);
    iniciarRonda();
  });

  socket.on('elegirPinte', (palo) => {
    let idx = estado.jugadores.findIndex(j => j.id === socket.id);
    if (estado.fase !== 'ELIGIENDO_PINTE' || idx !== estado.manoIndex) return;
    if (!PALOS.includes(palo)) return;

    estado.triunfo = { palo, valor: 'Elegido' };
    estado.fase = 'APOSTANDO';
    actualizarTodos();
  });

  socket.on('siguienteRonda', () => {
    if (estado.fase === 'FIN_RONDA') iniciarRonda();
  });

  socket.on('reiniciarPartida', () => {
    estado.estructuraRondas = [];
    estado.indiceRonda = 0;
    estado.fase = 'ESPERANDO';
    estado.triunfo = null;
    estado.mesa = [];
    estado.turnoIndex = 0;
    estado.manoIndex = 0;
    estado.manoInicial = 0;
    estado.paloArrastre = null;
    estado.dobleOros = false;
    estado.dobleOrosSoloTodas = false;
    estado.jugadores.forEach(j => {
      j.mano = [];
      j.apuesta = null;
      j.bazas = 0;
      j.puntos = 0;
    });
    actualizarTodos();
  });

  socket.on('apostar', (cantidad) => {
    let idx = estado.jugadores.findIndex(j => j.id === socket.id);
    if (estado.fase !== 'APOSTANDO' || idx !== estado.turnoIndex) return;
    let rondaInfo = estado.estructuraRondas.at(estado.indiceRonda);
    let apuestasHechas = estado.jugadores.filter(j => j.apuesta !== null);
    if (apuestasHechas.length === estado.jugadores.length - 1) {
      let sumaActual = apuestasHechas.reduce((acc, j) => acc + j.apuesta, 0);
      if (sumaActual + cantidad === rondaInfo.cartas) {
        return socket.emit('errorMsg', 'No puedes pedir ' + cantidad + ': la suma igualaría las ' + rondaInfo.cartas + ' cartas.');
      }
    }
    estado.jugadores.at(idx).apuesta = cantidad;
    estado.turnoIndex = (estado.turnoIndex + 1) % estado.jugadores.length;
    if (estado.jugadores.every(j => j.apuesta !== null)) {
      estado.fase = 'JUGANDO';
    }
    actualizarTodos();
  });

  socket.on('tirarCarta', (cartaId) => {
    let idx = estado.jugadores.findIndex(j => j.id === socket.id);
    if (estado.fase !== 'JUGANDO' || idx !== estado.turnoIndex) return;
    let jugador = estado.jugadores.at(idx);
    let cartaIndex = jugador.mano.findIndex(c => c.id === cartaId);
    if (cartaIndex === -1) return;
    let carta = jugador.mano.at(cartaIndex);
    let paloTriunfo = estado.triunfo ? estado.triunfo.palo : 'Ninguno';
    if (estado.mesa.length > 0) {
      let cartasArrastre = jugador.mano.filter(c => c.palo === estado.paloArrastre);
      let tienePaloArrastre = cartasArrastre.length > 0;
      let triunfosEnMesa = estado.mesa
        .filter(m => paloTriunfo !== 'Ninguno' && m.carta.palo === paloTriunfo)
        .map(m => FUERZA[m.carta.valor]);
      let maxTriunfoMesa = triunfosEnMesa.length > 0 ? Math.max(...triunfosEnMesa) : 0;
      if (tienePaloArrastre) {
        if (carta.palo !== estado.paloArrastre) {
          return socket.emit('errorMsg', 'Debes asistir al palo de ' + estado.paloArrastre);
        }
        if (maxTriunfoMesa === 0 && estado.paloArrastre !== paloTriunfo) {
          let maxArrastreMesa = Math.max(
            ...estado.mesa
              .filter(m => m.carta.palo === estado.paloArrastre)
              .map(m => FUERZA[m.carta.valor])
          );
          let puedeSubirArrastre = cartasArrastre.some(c => FUERZA[c.valor] > maxArrastreMesa);
          if (puedeSubirArrastre && FUERZA[carta.valor] <= maxArrastreMesa) {
            return socket.emit('errorMsg', 'Debes superar la carta más alta de ' + estado.paloArrastre);
          }
        }
      } else if (paloTriunfo !== 'Ninguno') {
        let misTriunfos = jugador.mano.filter(c => c.palo === paloTriunfo);
        if (maxTriunfoMesa === 0) {
          if (misTriunfos.length > 0 && carta.palo !== paloTriunfo) {
            return socket.emit('errorMsg', 'No tienes ' + estado.paloArrastre + ', debes fallar con triunfo (' + paloTriunfo + ')');
          }
        } else {
          let triunfosSuperiores = misTriunfos.filter(c => FUERZA[c.valor] > maxTriunfoMesa);
          if (triunfosSuperiores.length > 0) {
            if (carta.palo !== paloTriunfo || FUERZA[carta.valor] <= maxTriunfoMesa) {
              return socket.emit('errorMsg', 'Debes pisar con un triunfo mayor (' + paloTriunfo + ')');
            }
          }
        }
      }
    } else {
      estado.paloArrastre = carta.palo;
    }
    jugador.mano.splice(cartaIndex, 1);
    estado.mesa.push({ jugadorId: jugador.id, nombre: jugador.nombre, carta });
    if (estado.mesa.length === estado.jugadores.length) {
      estado.fase = 'RECOGIENDO';
      actualizarTodos();
      setTimeout(resolverBaza, 2000);
    } else {
      estado.turnoIndex = (estado.turnoIndex + 1) % estado.jugadores.length;
      actualizarTodos();
    }
  });

  socket.on('disconnect', () => {
    if (estado.fase === 'ESPERANDO') {
      estado.jugadores = estado.jugadores.filter(j => j.id !== socket.id);
    } else {
      let j = estado.jugadores.find(j => j.id === socket.id);
      if (j) j.desconectado = true;
    }
    if (estado.jugadores.length === 0 || estado.jugadores.every(j => j.desconectado)) {
      estado.fase = 'ESPERANDO';
      estado.jugadores = [];
    }
    actualizarTodos();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Servidor Pocha listo en puerto ' + PORT));
 
