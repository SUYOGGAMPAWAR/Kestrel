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

function makeLabelTexture(text, bg = null, fg = '#f8f6f0', w = 256, h = 48, font = 'bold 20px monospace') {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.fillStyle = fg;
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, w / 2, h / 2);
  return c;
}

export class CircuitLab3D {
  constructor(container, { onSelect, onMove } = {}) {
    this.container = container;
    this.onSelect = onSelect;
    this.onMove = onMove;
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
      this.scene.background = new THREE.Color(0x161411);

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
      this.controls.enablePan = true;
      this.controls.screenSpacePanning = false;
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN,
      };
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
      const grid = new THREE.GridHelper(60, 60, 0x332e26, 0x1e1b17);
      grid.position.y = -0.02;
      this.scene.add(grid);

      this.rootGroup = new THREE.Group();
      this.scene.add(this.rootGroup);

      // Click-to-select & Double-click-to-drag-anywhere on workbench
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      const hitPoint = new THREE.Vector3();
      let downPos = null;
      let dragTarget = null;

      const setPointer = (e) => {
        const rect = this.renderer.domElement.getBoundingClientRect();
        pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, this.camera);
      };

      const pickTarget = (e) => {
        setPointer(e);
        const hits = raycaster.intersectObjects(this.pickables, true);
        if (!hits.length) return null;
        let cur = hits[0].object;
        while (cur && !cur.userData?.selectTarget) cur = cur.parent;
        return cur ? { target: cur.userData.selectTarget, group: cur } : null;
      };

      this.renderer.domElement.addEventListener('dblclick', (e) => {
        const picked = pickTarget(e);
        if (!picked) return;
        dragTarget = picked;
        this.isDragging = true;
        this.controls.enabled = false;
        this.renderer.domElement.style.cursor = 'grabbing';
        if (this.onSelect) this.onSelect(picked.target);
      });

      this.renderer.domElement.addEventListener('pointermove', (e) => {
        if (!dragTarget) return;
        setPointer(e);
        if (raycaster.ray.intersectPlane(floorPlane, hitPoint)) {
          const clampedX = Math.max(-18, Math.min(18, hitPoint.x));
          const clampedZ = Math.max(-12, Math.min(12, hitPoint.z));
          dragTarget.group.position.set(clampedX, 0, clampedZ);
          if (this.onMove) {
            const svgX = Math.round((clampedX / 14) * 640 + 320);
            const svgY = Math.round((clampedZ / 8) * 330 + 165);
            this.onMove(dragTarget.target, svgX, svgY);
          }
        }
      });

      this.renderer.domElement.addEventListener('pointerdown', (e) => {
        downPos = { x: e.clientX, y: e.clientY };
        if (dragTarget) {
          dragTarget = null;
          this.isDragging = false;
          this.controls.enabled = true;
          this.renderer.domElement.style.cursor = 'default';
          if (this.circuit) this.updateCircuit(this.circuit, this.running);
        }
      });

      this.renderer.domElement.addEventListener('pointerup', (e) => {
        if (dragTarget) return;
        if (!downPos || Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;
        const picked = pickTarget(e);
        if (picked && this.onSelect) this.onSelect(picked.target);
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

  fitAll() {
    if (!this.ready || !this.camera || !this.controls) return;
    this.camera.position.set(0, 8.5, 11.5);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
  }

  setPanMode(enabled) {
    if (!this.ready || !this.controls || !this.THREE) return;
    const { THREE } = this;
    this.controls.mouseButtons = enabled
      ? { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }
      : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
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

  _buildHeaderRail(pinNames, length, labelSide = 1, isMale = false) {
    const { THREE } = this;
    const g = new THREE.Group();
    const count = pinNames.length;
    const step = length / count;
    const housingMat = new THREE.MeshStandardMaterial({ color: 0x161618, roughness: 0.55 });
    const goldMat = new THREE.MeshStandardMaterial({ color: 0xd4a359, metalness: 0.85, roughness: 0.25 });

    if (isMale) {
      const strip = new THREE.Mesh(new THREE.BoxGeometry(length, 0.08, 0.14), housingMat);
      strip.position.y = 0.04;
      g.add(strip);
      for (let i = 0; i < count; i += 1) {
        const px = -length / 2 + step * (i + 0.5);
        const pin = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.24, 0.035), goldMat);
        pin.position.set(px, 0.12, 0);
        g.add(pin);
      }
    } else {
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
    }

    // Crisp right-side-up silkscreen pin labels drawn per pin slot
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 64;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f2eee4';
    ctx.font = count > 16 ? 'bold 20px monospace' : 'bold 24px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const slotW = c.width / count;
    for (let i = 0; i < count; i += 1) {
      ctx.fillText(pinNames[i], slotW * (i + 0.5), c.height / 2);
    }
    const tex = new THREE.CanvasTexture(c);
    const labelPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(length, 0.22),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true })
    );
    labelPlane.rotation.x = -Math.PI / 2;
    labelPlane.position.set(0, 0.076, labelSide * 0.23);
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
    const w = isMega ? 4.4 : isNano ? 2.3 : isEsp ? 2.9 : isPico ? 2.8 : 3.4;
    const d = isNano ? 1.15 : isEsp ? 1.55 : isPico ? 1.35 : isStm ? 1.35 : 2.5;

    // PCB substrate
    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(w, 0.14, d),
      new THREE.MeshStandardMaterial({ color: pcbHex, roughness: 0.45, metalness: 0.1 })
    );
    pcb.position.y = 0.07;
    pcb.castShadow = true;
    pcb.receiveShadow = true;
    g.add(pcb);

    // Silver USB port
    const metalMat = new THREE.MeshStandardMaterial({ color: 0xd0d7de, metalness: 0.85, roughness: 0.25 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x111214, roughness: 0.7 });
    const usbW = isUnoOrMega(boardName) ? 0.65 : 0.42;
    const usbH = isUnoOrMega(boardName) ? 0.52 : 0.18;
    const usbD = isUnoOrMega(boardName) ? 0.55 : 0.34;
    const usb = new THREE.Mesh(new THREE.BoxGeometry(usbD, usbH, usbW), metalMat);
    usb.position.set(-w / 2 + usbD / 2 - 0.1, 0.14 + usbH / 2, isUnoOrMega(boardName) ? -0.48 : 0);
    usb.castShadow = true;
    g.add(usb);
    const usbHole = new THREE.Mesh(new THREE.BoxGeometry(0.05, usbH * 0.62, usbW * 0.68), darkMat);
    usbHole.position.set(-w / 2 - 0.09, 0.14 + usbH / 2, usb.position.z);
    g.add(usbHole);

    let titlePos = new THREE.Vector3(0.25, 0.146, -0.45);

    if (isUnoOrMega(boardName)) {
      const jack = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.52, 0.46), darkMat);
      jack.position.set(-w / 2 + 0.34, 0.4, 0.72);
      jack.castShadow = true;
      g.add(jack);
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.12, 16), darkMat);
      barrel.rotation.z = Math.PI / 2;
      barrel.position.set(-w / 2 - 0.02, 0.4, 0.72);
      g.add(barrel);

      const ic = new THREE.Mesh(
        isMega ? new THREE.BoxGeometry(0.75, 0.16, 0.75) : new THREE.BoxGeometry(1.45, 0.18, 0.45),
        darkMat
      );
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

      const digRail = this._buildHeaderRail(['SCL', 'SDA', 'AREF', 'GND', '13', '12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '1', '0'], w - 0.75, 1, false);
      digRail.position.set(0.2, 0.07, -d / 2 + 0.16);
      g.add(digRail);

      const pwrPins = isMega
        ? ['IOREF', 'RST', '3.3V', '5V', 'GND', 'VIN', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'A13', 'A14', 'A15']
        : ['IOREF', 'RST', '3.3V', '5V', 'GND', 'VIN', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5'];
      const pwrRail = this._buildHeaderRail(pwrPins, w - 0.85, -1, false);
      pwrRail.position.set(0.24, 0.07, d / 2 - 0.16);
      g.add(pwrRail);
    } else if (isPico) {
      const rp2040 = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.12, 0.46), darkMat);
      rp2040.position.set(0.15, 0.2, 0);
      g.add(rp2040);
      const bootsel = new THREE.Mesh(
        new THREE.BoxGeometry(0.22, 0.1, 0.16),
        new THREE.MeshStandardMaterial({ color: 0xf4f1ea })
      );
      bootsel.position.set(-0.62, 0.19, 0.12);
      g.add(bootsel);
      const topPins = this._buildHeaderRail(['VBUS', 'VSYS', 'GND', '3V3E', '3V3', 'VREF', 'GP28', 'GND', 'GP27', 'GP26', 'RUN', 'GP22', 'GND', 'GP21', 'GP20', 'GP19', 'GP18', 'GP17', 'GP16'], w - 0.28, 1, true);
      topPins.position.set(0, 0.07, -d / 2 + 0.12);
      g.add(topPins);
      const botPins = this._buildHeaderRail(['GP0', 'GP1', 'GND', 'GP2', 'GP3', 'GP4', 'GP5', 'GND', 'GP6', 'GP7', 'GP8', 'GP9', 'GND', 'GP10', 'GP11', 'GP12', 'GP13', 'GND', 'GP14', 'GP15'], w - 0.28, -1, true);
      botPins.position.set(0, 0.07, d / 2 - 0.12);
      g.add(botPins);
      titlePos = new THREE.Vector3(0.85, 0.146, 0);
    } else if (isNano) {
      const atmega = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.12, 0.42), darkMat);
      atmega.rotation.y = Math.PI / 4;
      atmega.position.set(0.1, 0.2, 0);
      g.add(atmega);
      const topPins = this._buildHeaderRail(['D12', 'D11', 'D10', 'D9', 'D8', 'D7', 'D6', 'D5', 'D4', 'D3', 'D2', 'GND', 'RST', 'RX0', 'TX1'], w - 0.3, 1, true);
      topPins.position.set(0.06, 0.07, -d / 2 + 0.12);
      g.add(topPins);
      const botPins = this._buildHeaderRail(['D13', '3V3', 'REF', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', '5V', 'RST', 'GND', 'VIN'], w - 0.3, -1, true);
      botPins.position.set(0.06, 0.07, d / 2 - 0.12);
      g.add(botPins);
      titlePos = new THREE.Vector3(0.68, 0.146, 0);
    } else if (isStm) {
      const stm = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.12, 0.44), darkMat);
      stm.rotation.y = Math.PI / 4;
      stm.position.set(0.05, 0.2, 0);
      g.add(stm);
      const bootJmp = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.12, 0.22), new THREE.MeshStandardMaterial({ color: 0xe6b800 }));
      bootJmp.position.set(-0.55, 0.2, -0.15);
      g.add(bootJmp);
      const topPins = this._buildHeaderRail(['B12', 'B13', 'B14', 'B15', 'A8', 'A9', 'A10', 'A11', 'A12', 'A15', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', '5V', 'GND', '3V3'], w - 0.28, 1, true);
      topPins.position.set(0, 0.07, -d / 2 + 0.12);
      g.add(topPins);
      const botPins = this._buildHeaderRail(['VBAT', 'C13', 'C14', 'C15', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'B0', 'B1', 'B10', 'B11', 'RST', '3V3', 'GND', 'GND'], w - 0.28, -1, true);
      botPins.position.set(0, 0.07, d / 2 - 0.12);
      g.add(botPins);
      titlePos = new THREE.Vector3(0.75, 0.146, 0);
    } else {
      // ESP32-DevKitV1
      const rfShield = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.18, 0.72), metalMat);
      rfShield.position.set(0.65, 0.22, 0);
      g.add(rfShield);
      const topPins = this._buildHeaderRail(['3V3', 'GND', 'D15', 'D2', 'D4', 'RX2', 'TX2', 'D5', 'D18', 'D19', 'D21', 'RX0', 'TX0', 'D22', 'D23'], w - 0.3, 1, true);
      topPins.position.set(0, 0.07, -d / 2 + 0.14);
      g.add(topPins);
      const botPins = this._buildHeaderRail(['EN', 'VP', 'VN', 'D34', 'D35', 'D32', 'D33', 'D25', 'D26', 'D27', 'D14', 'D12', 'D13', 'GND', 'VIN'], w - 0.3, -1, true);
      botPins.position.set(0, 0.07, d / 2 - 0.14);
      g.add(botPins);
      titlePos = new THREE.Vector3(-0.35, 0.146, 0);
    }

    // Silkscreen board title + Power LED
    const titleTex = new THREE.CanvasTexture(makeLabelTexture(boardName, null, '#ffffff', 384, 56, 'bold 26px sans-serif'));
    const titleMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.35, 0.22), new THREE.MeshBasicMaterial({ map: titleTex, transparent: true }));
    titleMesh.rotation.x = -Math.PI / 2;
    titleMesh.position.copy(titlePos);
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
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.78, 0.42, 28), new THREE.MeshStandardMaterial({ color: 0x1e6b9e, roughness: 0.38 }));
      body.position.y = 0.21;
      body.castShadow = true;
      g.add(body);
      const top = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.72, 0.04, 28), new THREE.MeshStandardMaterial({ color: 0x3b8ec4, roughness: 0.35 }));
      top.position.y = 0.43;
      g.add(top);
      // Crossed routing bars on top + dual antennas + front RJ45 ports
      const barMat = new THREE.MeshStandardMaterial({ color: 0xecf4ff, roughness: 0.4 });
      const b1 = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.03, 0.08), barMat);
      b1.position.y = 0.46;
      const b2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.03, 0.75), barMat);
      b2.position.y = 0.46;
      g.add(b1, b2);
      for (const ax of [-0.46, 0.46]) {
        const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.78, 10), darkMat);
        ant.position.set(ax, 0.56, -0.45);
        ant.rotation.x = -0.15;
        g.add(ant);
      }
      for (let i = 0; i < 4; i += 1) {
        const port = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.1, 0.06), darkMat);
        port.position.set(-0.27 + i * 0.18, 0.18, 0.76);
        g.add(port);
      }
    } else if (p.type === 'switch' || p.type === 'l3switch' || p.type === 'hub') {
      const col = p.type === 'hub' ? 0x4a5568 : p.type === 'l3switch' ? 0x2b6cb0 : 0x1d5e8c;
      const box = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.34, 0.9), new THREE.MeshStandardMaterial({ color: col, roughness: 0.38, metalness: 0.15 }));
      box.position.y = 0.17;
      box.castShadow = true;
      g.add(box);
      const faceplate = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.24, 0.03), new THREE.MeshStandardMaterial({ color: 0x151922 }));
      faceplate.position.set(0, 0.17, 0.45);
      g.add(faceplate);
      const linkMat = new THREE.MeshBasicMaterial({ color: p.active ? 0x7fb069 : 0x4a5568 });
      for (let i = 0; i < 8; i += 1) {
        const port = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.1, 0.04), darkMat);
        port.position.set(-0.66 + i * 0.15, 0.15, 0.47);
        const led = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.02), linkMat);
        led.position.set(-0.66 + i * 0.15, 0.23, 0.47);
        g.add(port, led);
      }
      for (let s = 0; s < 2; s += 1) {
        const sfp = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.11, 0.04), metalMat);
        sfp.position.set(0.58 + s * 0.17, 0.16, 0.47);
        g.add(sfp);
      }
    } else if (p.type === 'ap') {
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.62, 0.16, 24), new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.3 }));
      base.position.y = 0.08;
      base.castShadow = true;
      g.add(base);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.025, 10, 24), new THREE.MeshBasicMaterial({ color: p.active ? 0x58a6ff : 0x64748b }));
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.165;
      g.add(ring);
      for (const ax of [-0.4, 0.4]) {
        const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.72, 10), darkMat);
        ant.position.set(ax, 0.44, -0.26);
        g.add(ant);
      }
    } else if (p.type === 'server') {
      const chassis = new THREE.Mesh(new THREE.BoxGeometry(0.92, 1.25, 0.85), new THREE.MeshStandardMaterial({ color: 0x232933, roughness: 0.4, metalness: 0.2 }));
      chassis.position.y = 0.625;
      chassis.castShadow = true;
      g.add(chassis);
      const bezel = new THREE.Mesh(new THREE.BoxGeometry(0.84, 1.15, 0.04), new THREE.MeshStandardMaterial({ color: 0x15181f }));
      bezel.position.set(0, 0.625, 0.43);
      g.add(bezel);
      for (let i = 0; i < 4; i += 1) {
        const bay = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.16, 0.03), new THREE.MeshStandardMaterial({ color: 0x333c4a, metalness: 0.3 }));
        bay.position.set(0, 0.26 + i * 0.22, 0.455);
        const led = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.04, 0.02), new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? 0x7fb069 : 0x58a6ff }));
        led.position.set(0.28, 0.26 + i * 0.22, 0.472);
        g.add(bay, led);
      }
    } else if (p.type === 'firewall') {
      const box = new THREE.Mesh(new THREE.BoxGeometry(1.35, 0.38, 0.82), new THREE.MeshStandardMaterial({ color: 0x9b2c2c, roughness: 0.4, metalness: 0.15 }));
      box.position.y = 0.19;
      box.castShadow = true;
      g.add(box);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.07, 0.03), new THREE.MeshBasicMaterial({ color: 0xf56565 }));
      strip.position.set(0, 0.31, 0.415);
      g.add(strip);
      for (let i = 0; i < 5; i += 1) {
        const port = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.11, 0.04), darkMat);
        port.position.set(-0.42 + i * 0.21, 0.14, 0.415);
        g.add(port);
      }
    } else if (p.type === 'pc') {
      // Monitor + stand + mini tower + keyboard
      const standBase = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.04, 0.3), darkMat);
      standBase.position.set(-0.18, 0.02, -0.05);
      const neck = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.32, 0.08), darkMat);
      neck.position.set(-0.18, 0.2, -0.1);
      const bezel = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.66, 0.06), darkMat);
      bezel.position.set(-0.18, 0.56, -0.05);
      bezel.castShadow = true;
      const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.56), new THREE.MeshBasicMaterial({ color: p.active ? 0x2b6cb0 : 0x151922 }));
      screen.position.set(-0.18, 0.56, -0.015);
      const tower = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.72, 0.58), new THREE.MeshStandardMaterial({ color: 0x2d3440, roughness: 0.45 }));
      tower.position.set(0.6, 0.36, -0.04);
      tower.castShadow = true;
      const pwrLed = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.03, 0.02), new THREE.MeshBasicMaterial({ color: 0x7fb069 }));
      pwrLed.position.set(0.6, 0.62, 0.255);
      const kbd = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.04, 0.24), new THREE.MeshStandardMaterial({ color: 0x3b4252 }));
      kbd.position.set(-0.18, 0.02, 0.34);
      g.add(standBase, neck, bezel, screen, tower, pwrLed, kbd);
    } else if (p.type === 'ipphone') {
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.2, 0.72), darkMat);
      base.position.y = 0.1;
      base.castShadow = true;
      const lcd = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.05, 0.26), new THREE.MeshBasicMaterial({ color: 0x3182ce }));
      lcd.position.set(0.14, 0.21, -0.14);
      const handset = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.14, 0.66), new THREE.MeshStandardMaterial({ color: 0x2d3748 }));
      handset.position.set(-0.24, 0.26, 0);
      const keypad = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.03, 0.28), new THREE.MeshStandardMaterial({ color: 0x4a5568 }));
      keypad.position.set(0.14, 0.21, 0.16);
      g.add(base, lcd, handset, keypad);
    } else if (p.type === 'printer') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.44, 0.78), new THREE.MeshStandardMaterial({ color: 0xcbd5e0, roughness: 0.4 }));
      body.position.y = 0.22;
      body.castShadow = true;
      const tray = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.28, 0.06), new THREE.MeshStandardMaterial({ color: 0xf7fafc }));
      tray.position.set(0, 0.48, -0.22);
      tray.rotation.x = -0.25;
      const slot = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.06, 0.18), darkMat);
      slot.position.set(0, 0.22, 0.36);
      g.add(body, tray, slot);
    } else if (p.type === 'modem') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.82, 0.68), new THREE.MeshStandardMaterial({ color: 0x1e222a, roughness: 0.4 }));
      body.position.y = 0.41;
      body.castShadow = true;
      g.add(body);
      for (let i = 0; i < 3; i += 1) {
        const led = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.05, 0.05), new THREE.MeshBasicMaterial({ color: 0x7fb069 }));
        led.position.set(0, 0.28 + i * 0.16, 0.35);
        g.add(led);
      }
    } else if (p.type === 'cloud') {
      const cMat = new THREE.MeshStandardMaterial({ color: 0x63b3ed, roughness: 0.35, transparent: true, opacity: 0.88 });
      const s1 = new THREE.Mesh(new THREE.SphereGeometry(0.45, 16, 12), cMat);
      s1.position.set(0, 0.42, 0);
      const s2 = new THREE.Mesh(new THREE.SphereGeometry(0.34, 14, 10), cMat);
      s2.position.set(-0.42, 0.32, 0.05);
      const s3 = new THREE.Mesh(new THREE.SphereGeometry(0.34, 14, 10), cMat);
      s3.position.set(0.42, 0.32, -0.05);
      g.add(s1, s2, s3);
    } else if (p.type === 'lcd' || p.type === 'oled') {
      const isOled = p.type === 'oled';
      const pcb = new THREE.Mesh(new THREE.BoxGeometry(isOled ? 0.95 : 1.55, 0.1, isOled ? 0.72 : 0.78), bluePcb);
      pcb.position.y = 0.05;
      pcb.castShadow = true;
      const bezel = new THREE.Mesh(new THREE.BoxGeometry(isOled ? 0.82 : 1.38, 0.12, isOled ? 0.5 : 0.54), darkMat);
      bezel.position.set(0, 0.16, 0.04);
      const scr = new THREE.Mesh(
        new THREE.PlaneGeometry(isOled ? 0.72 : 1.24, isOled ? 0.38 : 0.42),
        new THREE.MeshBasicMaterial({ color: isOled ? 0x0b1628 : p.active ? 0x7fb069 : 0x375c2b })
      );
      scr.rotation.x = -Math.PI / 2;
      scr.position.set(0, 0.225, 0.04);
      g.add(pcb, bezel, scr);
    } else if (p.type === 'pot') {
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.22, 0.68), new THREE.MeshStandardMaterial({ color: 0x1c5d99 }));
      base.position.y = 0.11;
      const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.1, 6), metalMat);
      nut.position.y = 0.27;
      const knob = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.24, 0.32, 20), darkMat);
      knob.position.y = 0.46;
      const tick = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.18), new THREE.MeshBasicMaterial({ color: 0xd4a359 }));
      tick.position.set(0, 0.63, 0.08);
      tick.rotation.y = (((Number(p.value ?? 50) - 50) / 50) * 2.2);
      g.add(base, nut, knob, tick);
    } else if (p.type === 'buzzer') {
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.34, 24), darkMat);
      cyl.position.y = 0.17;
      cyl.castShadow = true;
      const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.04, 16), new THREE.MeshBasicMaterial({ color: 0x090a0c }));
      hole.position.y = 0.345;
      g.add(cyl, hole);
    } else if (p.type === 'button') {
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.16, 0.58), new THREE.MeshStandardMaterial({ color: 0x3b4252 }));
      base.position.y = 0.08;
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, p.pressed ? 0.08 : 0.18, 16), new THREE.MeshStandardMaterial({ color: p.pressed ? 0xd4a359 : 0xc94a4a }));
      cap.position.y = p.pressed ? 0.2 : 0.25;
      g.add(base, cap);
    } else if (p.type === 'bulb') {
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.24, 18), metalMat);
      base.position.y = 0.12;
      const globe = new THREE.Mesh(
        new THREE.SphereGeometry(0.36, 20, 16),
        new THREE.MeshStandardMaterial({
          color: p.active ? 0xffe066 : 0xd8dee9,
          emissive: p.active ? 0xffc83d : 0x000000,
          emissiveIntensity: p.active ? 1.5 : 0,
          transparent: true,
          opacity: 0.88,
        })
      );
      globe.position.y = 0.52;
      g.add(base, globe);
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
    } else if (p.type === 'temp') {
      const pcb = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.1, 0.62), darkMat);
      pcb.position.y = 0.05;
      const cage = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.42, 0.32), new THREE.MeshStandardMaterial({ color: 0x3b8ec4, roughness: 0.35 }));
      cage.position.y = 0.31;
      g.add(pcb, cage);
    } else {
      // PIR / IR / LDR / MQ2 sensor module
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.12, 0.75), bluePcb);
      board.position.y = 0.06;
      board.castShadow = true;
      g.add(board);
      if (/pir|motion/i.test(p.label || '')) {
        const dome = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xf4f1ea, roughness: 0.3 }));
        dome.position.y = 0.12;
        g.add(dome);
      } else if (/mq|gas/i.test(p.label || '')) {
        const meshCap = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.32, 18), metalMat);
        meshCap.position.y = 0.28;
        g.add(meshCap);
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
    if (!this.ready || this.isDragging) return;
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
      { x: 55, y: 45 }, { x: 205, y: 45 }, { x: 355, y: 45 }, { x: 505, y: 45 },
      { x: 55, y: 140 }, { x: 205, y: 140 }, { x: 355, y: 140 }, { x: 505, y: 140 },
      { x: 55, y: 235 }, { x: 205, y: 235 }, { x: 355, y: 235 }, { x: 505, y: 235 },
    ];

    const netPosList = [];
    parts.forEach((p, idx) => {
      const fb = slots[idx % slots.length];
      const px = Number.isFinite(Number(p.x)) ? Number(p.x) : fb.x;
      const py = Number.isFinite(Number(p.y)) ? Number(p.y) : fb.y;
      const pos = new THREE.Vector3(mapX(px + 48), 0, mapZ(py + 28));
      const mesh = this._buildPartMesh(p);
      mesh.position.copy(pos);
      this.rootGroup.add(mesh);

      const isNet = netTypes.has(p.type);
      if (isNet) netPosList.push({ p, pos, idx });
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

    // 3D Ethernet/Patch cables between networking nodes (respects explicit p.connectTo)
    const netHub = netPosList.find((n) => n.p.type === 'switch' || n.p.type === 'l3switch' || n.p.type === 'hub')
      || netPosList.find((n) => n.p.type === 'router');
    netPosList.forEach((n, i) => {
      let target = null;
      if (n.p.connectTo === 'none') {
        target = null;
      } else if (n.p.connectTo) {
        target = netPosList.find((x) => x.p.id === n.p.connectTo && x.p.id !== n.p.id) || null;
      } else {
        target = netHub && netHub.p.id !== n.p.id ? netHub : (!netHub && i > 0 ? netPosList[i - 1] : null);
      }
      if (!target) return;
      const mid = target.pos.clone().lerp(n.pos, 0.5);
      mid.y += 0.65;
      const curve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(target.pos.x, 0.22, target.pos.z),
        mid,
        new THREE.Vector3(n.pos.x, 0.22, n.pos.z),
      ]);
      const linkUp = Boolean(n.p.active && target.p.active);
      const cableMat = new THREE.MeshStandardMaterial({
        color: linkUp ? 0x58a6ff : 0x3d4f63,
        emissive: linkUp ? 0x2b6cb0 : 0x000000,
        emissiveIntensity: linkUp ? 0.35 : 0,
      });
      this.rootGroup.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 20, 0.03, 8, false), cableMat));
      if (linkUp && running) {
        const pkt = new THREE.Mesh(new THREE.SphereGeometry(0.075, 10, 10), new THREE.MeshBasicMaterial({ color: 0x7cc6fe }));
        this.rootGroup.add(pkt);
        this.animItems.push({ kind: 'packet', mesh: pkt, curve, speed: 0.55, offset: i * 0.25 });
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
