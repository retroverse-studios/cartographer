// Draws the routes in rooms.js over the room pictures, and plays them back at
// the speed they were recorded. Screen units: 320 across (a 2600 pixel is two
// wide), 200 lines down.
(() => {
  const TOP = 4;
  const SHAPES = [{ key: 's', w: 8, h: 18 }, { key: 'a', w: 16, h: 6 }];
  const $ = (id) => document.getElementById(id);
  const over = $('over'), play = $('play'), picks = $('picks');
  let room = 9, frame = 0, timer = 0;

  const spot = (c, p) => [p[c * 2] * 2, p[c * 2 + 1] * 2 + TOP];
  // The line follows the middle of the shape.
  const trail = (c, path, end) => {
    let d = '', last = '';
    for (let f = 0; f <= end; f++) {
      const [x, y] = spot(c, path[f]);
      const at = `${x + SHAPES[c].w},${y + SHAPES[c].h / 2}`;
      if (at !== last) d += (d ? 'L' : 'M') + at;
      last = at;
    }
    return d;
  };

  function draw() {
    const path = ROOMS[room];
    over.innerHTML = SHAPES.slice(0, path[0].length / 2).map((s, c) => {
      const [x, y] = spot(c, path[frame]);
      return `<path class="trail ${s.key}" d="${trail(c, path, frame)}"/><rect class="shape ${s.key}" x="${x}" y="${y}" width="${s.w * 2}" height="${s.h}"/>`;
    }).join('');
  }
  function stop() {
    cancelAnimationFrame(timer);
    timer = 0;
    play.textContent = 'Play';
  }
  function start() {
    const path = ROOMS[room], from = performance.now();
    play.textContent = 'Stop';
    const tick = (now) => {
      frame = Math.min(path.length - 1, Math.max(0, Math.floor((now - from) * 60 / 1000)));
      draw();
      if (frame < path.length - 1) timer = requestAnimationFrame(tick);
      else stop();
    };
    timer = requestAnimationFrame(tick);
  }
  function show(n) {
    stop();
    room = n;
    frame = ROOMS[n].length - 1;
    $('room').src = `rooms/${n + 1}.png`;
    $('room').alt = `Room ${n + 1} of Stella Was Alone, as the cartridge draws it`;
    $('note').innerHTML = `<b>Room ${n + 1}, ${(ROOMS[n].length / 60).toFixed(1)} seconds.</b>`;
    [...picks.children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === n)));
    draw();
  }

  ROOMS.forEach((_, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = String(i + 1);
    b.setAttribute('aria-label', `Room ${i + 1}`);
    b.addEventListener('click', () => show(i));
    picks.append(b);
  });
  play.addEventListener('click', () => {
    if (!timer) return start();
    stop();
    frame = ROOMS[room].length - 1;
    draw();
  });
  $('controls').hidden = false;
  show(room);
})();
