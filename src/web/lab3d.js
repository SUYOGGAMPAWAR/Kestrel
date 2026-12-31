let threePromise = null;

async function loadThree() {
  if (!threePromise) {
    threePromise = Promise.all([
      import('https://esm.sh/three@0.170.0'),
      import('https://esm.sh/three@0.170.0/examples/jsm/controls/OrbitControls.js'),
    ]).then(([THREE, { OrbitControls }]) => ({ THREE, OrbitControls }));
  }
  return threePromise;
}

function makeLabelTexture(text, bg = '#0f6b78', fg = '#f8f6f0', w = 256, h = 48, font = 'bold 20px monospace') {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = fg;
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, w / 2, h / 2);
  return c;
}

export class CircuitLab3D {
  constructor(container, { onSelect } = {}) {
    this.container = container;
    this.onSelect = onSelect;
    this.ready = false;
    this.disposed = false;
    this.circuit = null;
    this.running = true;
    this.animItems = [];
    this.pickables = [];
    this.rafId = null;
    this.initPromise = this._init();
  }

  async _init() {
    try {
      const { THREE, OrbitControls } = await loadThree();
      if (this.disposed) return;
      this.THREE = THREE;
      const w = Math.max(320, this.container.clientWidth || 640);
      const h = Math.max(260, this.container.clientHeight || 340);

      this.scene = new THREE.Scene();
      this.scene.background = new THREE.Color(0x100f0d);

      this.camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 200);
      this.camera.position.set(0, 8.5, 11.5);

      this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.setSize(w, h);
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

      this.container.innerHTML = '';
      this.container.appendChild(this.renderer.domElement);
      this.renderer.domElement.style.width = '100%';
      this.renderer.domElement.style.height = '100%';
      this.renderer.domElement.style.display = 'block';

      this.controls = new OrbitControls(this.camera, this.renderer.domElement);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.06;
      this.controls.minDistance = 2.4;
      this.controls.maxDistance = 26;
      this.controls.maxPolarAngle = Math.PI / 2 - 0.05;

      // Studio lighting
      this.scene.add(new THREE.AmbientLight(0xffffff, 0.65));
      const keyLight = new THREE.DirectionalLight(0xfff6e5, 1.35);
      keyLight.position.set(6, 12, 8);
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      this.scene.add(keyLight);
      const rimLight = new THREE.DirectionalLight(0x7cc6fe, 0.45);
      rimLight.position.set(-8, 6, -6);
      this.scene.add(rimLight);

      // Subtle workbench grid
      const grid = new THREE.GridHelper(28, 28, 0x332e26, 0x1e1b17);
      grid.position.y = -0.02;
      this.scene.add(grid);

      this.rootGroup = new THREE.Group();
      this.scene.add(this.rootGroup);

      // Click-to-select (distinguish click vs orbit drag)
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      let downPos = null;
      this.renderer.domElement.addEventListener('pointerdown', (e) => {
        downPos = { x: e.clientX, y: e.clientY };
      });
      this.renderer.domElement.addEventListener('pointerup', (e) => {
        if (!downPos || Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;
        const rect = this.renderer.domElement.getBoundingClientRect();
        pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, this.camera);
        const hits = raycaster.intersectObjects(this.pickables, true);
        if (hits.length > 0 && this.onSelect) {
          let cur = hits[0].object;
          while (cur && !cur.userData?.selectTarget) cur = cur.parent;
          if (cur?.userData?.selectTarget) this.onSelect(cur.userData.selectTarget);
        }
      });

      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.container);
      this.ready = true;
      if (this.circuit) this.updateCircuit(this.circuit, this.running);
      this._animate();
    } catch {
      this.ready = false;
    }
  }

  resize() {
    if (!this.ready || !this.container) return;
    const w = Math.max(320, this.container.clientWidth || 640);
    const h = Math.max(260, this.container.clientHeight || 340);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  _animate() {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(() => this._animate());
    const t = performance.now() * 0.001;
    for (const item of this.animItems) {
      if (item.kind === 'packet' && item.curve) {
        const u = (t * (item.speed || 0.45) + (item.offset || 0)) % 1;
        item.mesh.position.copy(item.curve.getPointAt(u));
      } else if (item.kind === 'servo') {
        item.mesh.rotation.y += (item.targetRad - item.mesh.rotation.y) * 0.14;
      } else if (item.kind === 'motor' && item.active) {
        item.mesh.rotation.z += 0.25;
      } else if (item.kind === 'ledGlow') {
        item.mesh.scale.setScalar(item.active ? 1 + Math.sin(t * 7) * 0.08 : 0.001);
      }
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  _buildHeaderRail(pinNames, length, pcbColor = '#0f6b78') {
    const { THREE } = this;
    const g = new THREE.Group();
    const count = pinNames.length;
    const step = length / count;
    const housingMat = new THREE.MeshStandardMaterial({ color: 0x161618, roughness: 0.55 });
    const goldMat = new THREE.MeshStandardMaterial({ color: 0xd4a359, metalness: 0.85, roughness: 0.25 });

    const bar = new THREE.Mesh(new THREE.BoxGeometry(length, 0.28, 0.22), housingMat);
    bar.position.y = 0.14;
    bar.castShadow = true;
    g.add(bar);

    for (let i = 0; i < count; i += 1) {
      const px = -length / 2 + step * (i + 0.5);
      const hole = new THREE.Mesh(new THREE.BoxGeometry(step * 0.52, 0.04, 0.12), goldMat);
      hole.position.set(px, 0.285, 0);
      g.add(hole);
    }

    const canvas = makeLabelTexture(pinNames.join(' '), pcbColor, '#f2eee4', 512, 48, 'bold 17px monospace');
    const tex = new THREE.CanvasTexture(canvas);
    const labelPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(length, 0.24),
      new THREE.MeshBasicMaterial({ map: tex })
    );
    labelPlane.rotation.x = -Math.PI / 2;
    labelPlane.position.set(0, 0.075, 0.24);
    g.add(labelPlane);
    return g;
  }

  _buildBoardMesh(boardName) {
    const { THREE } = this;
    const g = new THREE.Group();
    const isEsp = /esp32/i.test(boardName);
    const isPico = /pico/i.test(boardName);
    const isStm = /stm32|bluepill/i.test(boardName);
    const isMega = /mega/i.test(boardName);
    const isNano = /nano/i.test(boardName);

    const pcbHex = isEsp ? 0x1d2026 : isPico ? 0x1b6e44 : isStm ? 0x19488f : 0x0f6b78;
    const pcbStr = isEsp ? '#1d2026' : isPico ? '#1b6e44' : isStm ? '#19488f' : '#0f6b78';
    const w = isMega ? 4.4 : isNano ? 2.2 : isEsp ? 2.8 : isPico ? 2.5 : 3.4;
    const d = isNano ? 1.1 : isEsp || isPico ? 1.45 : 2.5;

    // PCB substrate
    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(w, 0.14, d),
      new THREE.MeshStandardMaterial({ color: pcbHex, roughness: 0.45, metalness: 0.1 })
    );
    pcb.position.y = 0.07;
    pcb.castShadow = true;
    pcb.receiveShadow = true;
    g.add(pcb);

    // Silver USB port (USB-B on Uno/Mega, Micro/USB-C on others)
    const metalMat = new THREE.MeshStandardMaterial({ color: 0xd0d7de, metalness: 0.85, roughness: 0.25 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x111214, roughness: 0.7 });
    const usbW = isUnoOrMega(boardName) ? 0.65 : 0.42;
    const usbH = isUnoOrMega(boardName) ? 0.52 : 0.2;
    const usbD = isUnoOrMega(boardName) ? 0.55 : 0.36;
    const usb = new THREE.Mesh(new THREE.BoxGeometry(usbD, usbH, usbW), metalMat);
    usb.position.set(-w / 2 + usbD / 2 - 0.1, 0.14 + usbH / 2, isUnoOrMega(boardName) ? -0.48 : 0);
    usb.castShadow = true;
    g.add(usb);
    const usbHole = new THREE.Mesh(new THREE.BoxGeometry(0.05, usbH * 0.62, usbW * 0.68), darkMat);
    usbHole.position.set(-w / 2 - 0.09, 0.14 + usbH / 2, usb.position.z);
    g.add(usbHole);

    // Barrel Jack on Uno / Mega
    if (isUnoOrMega(boardName)) {
      const jack = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.52, 0.46), darkMat);
      jack.position.set(-w / 2 + 0.34, 0.4, 0.72);
      jack.castShadow = true;
      g.add(jack);
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.12, 16), darkMat);
      barrel.rotation.z = Math.PI / 2;
      barrel.position.set(-w / 2 - 0.02, 0.4, 0.72);
      g.add(barrel);

      // ATmega328P / 2560 IC + silver crystal + Reset button + ICSP 2x3
      const ic = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.18, 0.45), darkMat);
      ic.position.set(0.35, 0.23, 0.25);
      ic.castShadow = true;
      g.add(ic);

      const xtal = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.16, 0.18), metalMat);
      xtal.position.set(-0.45, 0.22, -0.05);
      g.add(xtal);

      const rstBase = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.1, 0.26), metalMat);
      rstBase.position.set(-w / 2 + 0.32, 0.19, -0.95);
      g.add(rstBase);
      const rstCap = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.08, 0.08, 12),
        new THREE.MeshStandardMaterial({ color: 0xd94f43 })
      );
      rstCap.position.set(-w / 2 + 0.32, 0.26, -0.95);
      g.add(rstCap);

      // Digital rail (top) & Power/Analog rail (bottom) with readable pin labels
      const digRail = this._buildHeaderRail(['SCL', 'SDA', 'AREF', 'GND', '13', '12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '1', '0'], w - 0.65, pcbStr);
      digRail.position.set(0.18, 0.07, -d / 2 + 0.18);
      g.add(digRail);

      const pwrRail = this._buildHeaderRail(['IOREF', 'RST', '3.3V', '5V', 'GND', 'VIN', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5'], w - 0.8, pcbStr);
      pwrRail.rotation.y = Math.PI;
      pwrRail.position.set(0.22, 0.07, d / 2 - 0.18);
      g.add(pwrRail);
    } else {
      // ESP32 RF shield or RP2040 / STM32 IC + dual pin rows
      const chip = new THREE.Mesh(
        new THREE.BoxGeometry(0.85, 0.18, 0.72),
        isEsp ? metalMat : darkMat
      );
      chip.position.set(0.45, 0.22, 0);
      g.add(chip);

      const topPins = this._buildHeaderRail(['3V3', 'EN', 'VP', 'VN', '34', '35', '32', '33', '25', '26', '27', '14', '12', 'GND'], w - 0.35, pcbStr);
      topPins.position.set(0, 0.07, -d / 2 + 0.15);
      g.add(topPins);
      const botPins = this._buildHeaderRail(['VIN', 'GND', '13', '15', '2', '4', '16', '17', '5', '18', '19', '21', '22', '23'], w - 0.35, pcbStr);
      botPins.rotation.y = Math.PI;
      botPins.position.set(0, 0.07, d / 2 - 0.15);
      g.add(botPins);
    }

    // Silkscreen board title + Power LED
    const titleTex = new THREE.CanvasTexture(makeLabelTexture(boardName, pcbStr, '#ffffff', 384, 56, 'bold 26px sans-serif'));
    const titleMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 0.28), new THREE.MeshBasicMaterial({ map: titleTex }));
    titleMesh.rotation.x = -Math.PI / 2;
    titleMesh.position.set(-0.2, 0.145, -0.42);
    g.add(titleMesh);

    const onLed = new THREE.Mesh(
      new THREE.BoxGeometry(0.1, 0.06, 0.06),
      new THREE.MeshBasicMaterial({ color: this.running ? 0x7fb069 : 0xd4a359 })
    );
    onLed.position.set(w / 2 - 0.35, 0.16, -0.2);
    g.add(onLed);

    g.userData.selectTarget = { kind: 'board' };
    this.pickables.push(g);
    return g;
  }

  _buildPartMesh(p) {
    const { THREE } = this;
    const g = new THREE.Group();
    const bluePcb = new THREE.MeshStandardMaterial({ color: 0x1c5d99, roughness: 0.45 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x1f2228, roughness: 0.55 });
    const metalMat = new THREE.MeshStandardMaterial({ color: 0xcfd6df, metalness: 0.85, roughness: 0.25 });

    if (p.type === 'led') {
      const col = /^#[0-9a-f]{3,8}$/i.test(p.color || '') ? p.color : '#ff5a4f';
      const leg1 = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.45, 8), metalMat);
      leg1.position.set(-0.1, 0.22, 0);
      const leg2 = leg1.clone();
      leg2.position.set(0.1, 0.22, 0);
      g.add(leg1, leg2);

      const domeMat = new THREE.MeshStandardMaterial({
        color: col,
        emissive: p.active ? col : 0x000000,
        emissiveIntensity: p.active ? 1.8 : 0,
        transparent: true,
        opacity: 0.9,
      });
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.28, 20), domeMat);
      cyl.position.y = 0.54;
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.24, 20, 14), domeMat);
      cap.position.y = 0.68;
      g.add(cyl, cap);

      const glow = new THREE.Mesh(
        new THREE.SphereGeometry(0.45, 16, 12),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.22 })
      );
      glow.position.y = 0.65;
      g.add(glow);
      this.animItems.push({ kind: 'ledGlow', mesh: glow, active: Boolean(p.active) });
    } else if (p.type === 'servo') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.78, 0.48), new THREE.MeshStandardMaterial({ color: 0x2674ba, roughness: 0.35 }));
      body.position.y = 0.39;
      body.castShadow = true;
      g.add(body);
      const hornPivot = new THREE.Group();
      hornPivot.position.set(0.22, 0.82, 0);
      const horn = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.08, 0.14), new THREE.MeshStandardMaterial({ color: 0xf4f1ea }));
      horn.position.x = 0.25;
      hornPivot.add(horn);
      g.add(hornPivot);
      this.animItems.push({ kind: 'servo', mesh: hornPivot, targetRad: (Number(p.angle || 0) * Math.PI) / 180 });
    } else if (p.type === 'motor') {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.95, 20), metalMat);
      cyl.rotation.z = Math.PI / 2;
      cyl.position.y = 0.38;
      g.add(cyl);
      const rotor = new THREE.Group();
      rotor.position.set(0.62, 0.38, 0);
      const blade1 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.7, 0.12), new THREE.MeshStandardMaterial({ color: 0xd4a359 }));
      const blade2 = blade1.clone();
      blade2.rotation.x = Math.PI / 2;
      rotor.add(blade1, blade2);
      g.add(rotor);
      this.animItems.push({ kind: 'motor', mesh: rotor, active: Boolean(p.active) });
    } else if (p.type === 'router') {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.78, 0.46, 28), new THREE.MeshStandardMaterial({ color: 0x1e6b9e, roughness: 0.4 }));
      cyl.position.y = 0.23;
      cyl.castShadow = true;
      g.add(cyl);
      const top = new THREE.Mesh(new THREE.CylinderGeometry(0.73, 0.73, 0.04, 28), new THREE.MeshStandardMaterial({ color: 0x3b8ec4 }));
      top.position.y = 0.47;
      g.add(top);
    } else if (p.type === 'switch' || p.type === 'l3switch' || p.type === 'hub') {
      const box = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.34, 0.85), new THREE.MeshStandardMaterial({ color: p.type === 'hub' ? 0x4a5568 : 0x1d5e8c, roughness: 0.4 }));
      box.position.y = 0.17;
      box.castShadow = true;
      g.add(box);
      for (let i = 0; i < 6; i += 1) {
        const port = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.11, 0.06), darkMat);
        port.position.set(-0.5 + i * 0.2, 0.16, 0.43);
        g.add(port);
      }
    } else if (p.type === 'ap') {
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.18, 0.75), new THREE.MeshStandardMaterial({ color: 0xd9e2ec, roughness: 0.35 }));
      base.position.y = 0.09;
      g.add(base);
      const ant1 = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.75, 10), darkMat);
      ant1.position.set(-0.35, 0.46, -0.25);
      const ant2 = ant1.clone();
      ant2.position.set(0.35, 0.46, -0.25);
      g.add(ant1, ant2);
    } else if (p.type === 'server' || p.type === 'firewall' || p.type === 'pc') {
      const col = p.type === 'firewall' ? 0xa33232 : 0x2c333d;
      const h = p.type === 'server' ? 1.15 : 0.75;
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.85, h, 0.75), new THREE.MeshStandardMaterial({ color: col, roughness: 0.45 }));
      box.position.y = h / 2;
      box.castShadow = true;
      g.add(box);
    } else if (/ultra|hc-sr04/i.test(p.label || '')) {
      const board = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.55, 0.1), bluePcb);
      board.position.y = 0.32;
      g.add(board);
      const can1 = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.35, 20), metalMat);
      can1.rotation.x = Math.PI / 2;
      can1.position.set(-0.3, 0.34, 0.18);
      const can2 = can1.clone();
      can2.position.x = 0.3;
      g.add(can1, can2);
    } else {
      // PIR / Temp / IR / Pot / Buzzer / Button / Cloud / Modem module
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.12, 0.75), bluePcb);
      board.position.y = 0.06;
      board.castShadow = true;
      g.add(board);
      if (/pir|motion/i.test(p.label || '')) {
        const dome = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xf4f1ea, roughness: 0.3 }));
        dome.position.y = 0.12;
        g.add(dome);
      } else {
        const chip = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.22, 0.42), darkMat);
        chip.position.y = 0.22;
        g.add(chip);
      }
    }

    // Floating crisp name tag below component
    const tex = new THREE.CanvasTexture(makeLabelTexture(`${p.label} (${p.pin})`, '#171613', '#ece8df', 320, 48, 'bold 20px sans-serif'));
    const tag = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.25), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
    tag.rotation.x = -Math.PI / 2;
    tag.position.set(0, 0.02, 0.88);
    g.add(tag);

    g.userData.selectTarget = { kind: 'part', id: p.id };
    this.pickables.push(g);
    return g;
  }

  updateCircuit(circuit, running = true) {
    this.circuit = circuit;
    this.running = running;
    if (!this.ready) return;
    const { THREE } = this;
    while (this.rootGroup.children.length > 0) {
      this.rootGroup.remove(this.rootGroup.children[0]);
    }
    this.animItems = [];
    this.pickables = [];

    const mapX = (svgX) => ((Number(svgX) - 320) / 640) * 14;
    const mapZ = (svgY) => ((Number(svgY) - 165) / 330) * 8;

    let boardCenter = new THREE.Vector3(0, 0.2, 0);
    if (circuit?.board) {
      const bp = circuit.boardPos || { x: 250, y: 95 };
      boardCenter = new THREE.Vector3(mapX(bp.x + 70), 0.16, mapZ(bp.y + 55));
      const boardMesh = this._buildBoardMesh(circuit.board);
      boardMesh.position.set(boardCenter.x, 0, boardCenter.z);
      this.rootGroup.add(boardMesh);
    }

    const parts = circuit?.parts || [];
    const netTypes = new Set(['router', 'switch', 'l3switch', 'hub', 'ap', 'firewall', 'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem']);
    const slots = [
      { x: 60, y: 55 },
      { x: 60, y: 205 },
      { x: 485, y: 55 },
      { x: 485, y: 205 },
      { x: 272, y: 245 },
    ];

    parts.forEach((p, idx) => {
      const fb = slots[idx % slots.length];
      const px = Number.isFinite(Number(p.x)) ? Number(p.x) : fb.x;
      const py = Number.isFinite(Number(p.y)) ? Number(p.y) : fb.y;
      const pos = new THREE.Vector3(mapX(px + 48), 0, mapZ(py + 28));
      const mesh = this._buildPartMesh(p);
      mesh.position.copy(pos);
      this.rootGroup.add(mesh);

      const isNet = netTypes.has(p.type);
      const isActive = Boolean(p.active || p.pressed || p.triggered || (p.type === 'servo' && Number(p.angle || 0) > 0) || (p.type === 'temp' && Number(p.value || 0) > 30));
      if (!isNet && circuit?.board) {
        const mid = boardCenter.clone().lerp(pos, 0.5);
        mid.y += 1.0;
        const curve = new THREE.CatmullRomCurve3([
          new THREE.Vector3(boardCenter.x, 0.28, boardCenter.z),
          mid,
          new THREE.Vector3(pos.x, 0.2, pos.z),
        ]);
        const wireMat = new THREE.MeshStandardMaterial({
          color: isActive ? 0xd4a359 : 0x5c574e,
          emissive: isActive ? 0xd4a359 : 0x000000,
          emissiveIntensity: isActive ? 0.35 : 0,
        });
        this.rootGroup.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 20, 0.032, 8, false), wireMat));
        if (isActive && running) {
          const pkt = new THREE.Mesh(new THREE.SphereGeometry(0.08, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffd25a }));
          this.rootGroup.add(pkt);
          this.animItems.push({ kind: 'packet', mesh: pkt, curve, speed: 0.65, offset: idx * 0.2 });
        }
      }
    });
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._ro?.disconnect();
    this.renderer?.dispose();
  }
}

function isUnoOrMega(name) {
  return /\b(uno|mega)\b/i.test(name || '');
}
