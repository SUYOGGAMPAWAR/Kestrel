import fs from 'node:fs';
import path from 'node:path';
import { invokeModel } from './providers.js';
import { resolveRoute } from './router.js';
import { resolveSafePath } from './tools.js';

export function createDefaultCircuit() {
  return {
    board: '',
    boardPos: { x: 250, y: 95 },
    boardConfig: {},
    parts: [],
    rules: [],
    firmware: '// Clean slate — drag a board & parts onto the canvas, or tell the agent what to build.',
  };
}

function nextFreePos(parts) {
  const slots = [
    { x: 65, y: 55 },
    { x: 65, y: 155 },
    { x: 65, y: 245 },
    { x: 475, y: 55 },
    { x: 475, y: 155 },
    { x: 475, y: 245 },
    { x: 270, y: 245 },
  ];
  return slots[parts.length % slots.length];
}

export function applyCircuitCommandLocal(circuit, command) {
  const next = JSON.parse(JSON.stringify(circuit || createDefaultCircuit()));
  if (!next.boardPos) next.boardPos = { x: 250, y: 95 };
  const text = String(command || '').trim();
  const lower = text.toLowerCase();
  const changes = [];

  if (/\b(clear|reset|empty|wipe|clean(\s+the)?\s+slate)\b/.test(lower)) {
    return {
      circuit: createDefaultCircuit(),
      summary: 'Cleared circuit board to a clean slate.',
    };
  }

  if (/\b(remove|delete)\b/.test(lower)) {
    const removed = [];
    const partFilters = [
      [/\bled\b/, (p) => p.type === 'led'],
      [/\b(bulb|lamp|relay)\b/, (p) => p.type === 'bulb'],
      [/\bbuzzer\b/, (p) => p.type === 'buzzer'],
      [/\bservo\b/, (p) => p.type === 'servo'],
      [/\bmotor\b/, (p) => p.type === 'motor'],
      [/\b(pot|potentiometer)\b/, (p) => p.type === 'pot'],
      [/\b(push\s*button|button|tactile\s*switch)\b/, (p) => p.type === 'button'],
      [/\b(temp|temperature|dht)\b/, (p) => p.type === 'temp'],
      [/\b(ir|infrared|ultrasonic|hc-sr04|sensor)\b/, (p) => p.type === 'sensor'],
      [/\brouter\b/, (p) => p.type === 'router'],
      [/\bswitch\b/, (p) => p.type === 'switch'],
      [/\b(access point|ap|wifi|wi-fi)\b/, (p) => p.type === 'ap'],
      [/\bfirewall\b/, (p) => p.type === 'firewall'],
      [/\bserver\b/, (p) => p.type === 'server'],
      [/\b(pc|host|workstation)\b/, (p) => p.type === 'pc'],
      [/\b(cloud|wan)\b/, (p) => p.type === 'cloud'],
      [/\bmodem\b/, (p) => p.type === 'modem'],
    ];
    for (const [re, pred] of partFilters) {
      if (re.test(lower)) {
        const dropIds = new Set(next.parts.filter(pred).map((p) => p.id));
        if (dropIds.size > 0) {
          next.parts = next.parts.filter((p) => !dropIds.has(p.id));
          next.rules = next.rules.filter((r) => !dropIds.has(r.inputId) && !dropIds.has(r.targetId));
          removed.push(...dropIds);
        }
      }
    }
    if (/\b(board|arduino|srduino|uno|nano|esp32|pico)\b/.test(lower) && next.board) {
      removed.push(next.board);
      next.board = '';
    }
    if (removed.length === 0 && /\b(remove|delete)\s+(it|last|that|this|one)\b/.test(lower)) {
      if (next.parts.length > 0) {
        const last = next.parts.pop();
        next.rules = next.rules.filter((r) => r.inputId !== last.id && r.targetId !== last.id);
        removed.push(last.label || last.id);
      } else if (next.board) {
        removed.push(next.board);
        next.board = '';
      }
    }
    return {
      circuit: next,
      summary: removed.length ? `Removed: ${removed.join(', ')}.` : 'No matching component found to remove.',
    };
  }

  const startsAsQuestion = /^\s*(how\s+(to|do|can|should|does)|explain|why|what|guide|steps|describe|walkthrough)\b|\?\s*$/i.test(lower);
  const isQuestion = startsAsQuestion || (
    /\b(how|explain|why|what|guide|steps|describe|walkthrough)\b|\?/.test(lower) &&
    !/\b(add|put|place|use|blink|flash|rotate|sound|turn|wire\s+up)\b/.test(lower)
  );
  if (isQuestion) {
    const guide = buildPartsAndWiringGuide(next);
    const wiring = checkCircuitWiring(next);
    const hwParts = next.parts.filter((p) => !NET_TYPES.has(p.type));
    const netParts = next.parts.filter((p) => NET_TYPES.has(p.type));
    const lines = [];
    if (!next.board && next.parts.length === 0) {
      return {
        circuit: next,
        summary: 'Your canvas is currently a clean slate.\nDrag a board (like Arduino Uno) and sensors/outputs from the tray below, or tell me what to build (e.g. "Blink red LED when temp > 30C"), then ask me how to wire or how it works!',
      };
    }
    if (next.board) {
      const logicV = BOARD_3V3.test(next.board) ? '3.3V' : '5V';
      lines.push(`**Board:** ${next.board} (${logicV} logic) — power via USB and upload sketch.ino.`);
    }
    if (guide.steps.length) {
      lines.push('**Wiring Steps:**');
      guide.steps.forEach((s, i) => {
        const refined = /ultra|hc-sr04/i.test(s)
          ? s.replace(/signal pin\s*→\s*([^\s,]+)/i, 'TRIG → $1, ECHO → D3')
          : s;
        lines.push(`${i + 1}. ${refined}`);
      });
    }
    if (hwParts.length || next.rules.length) {
      lines.push('**How the Electronics Work:**');
      if (next.rules.length) {
        next.rules.forEach((r) => lines.push(`• ${r.label}`));
      } else {
        for (const p of hwParts) {
          if (/ultra|hc-sr04/i.test(p.label || '')) {
            lines.push(`• ${p.label} (${p.pin}): Sends a 10 µs ultrasonic burst on TRIG and measures ECHO pulse width to calculate distance (cm = µs / 58).`);
          } else if (/pir/i.test(p.label || '')) {
            lines.push(`• ${p.label} (${p.pin}): Outputs HIGH when warm body motion is detected within ~7 m.`);
          } else if (p.type === 'temp') {
            lines.push(`• ${p.label} (${p.pin}): Streams digital temperature (°C) readings to ${next.board || 'the board'}.`);
          } else {
            lines.push(`• ${p.label} (${p.pin}): Connected to ${next.board || 'board'} for real-time I/O in loop().`);
          }
        }
        lines.push('• Add an output (LED, Buzzer, Servo, or Relay) or a rule so the board reacts automatically.');
      }
    }
    if (netParts.length) {
      lines.push('**How the Network Works:**');
      netParts.forEach((p) => {
        lines.push(`• ${p.label} (${p.pin}): ${p.type === 'router' ? 'Routes IP packets between subnets on ' + p.pin : p.type === 'switch' ? 'Forwards Ethernet frames across LAN ports' : 'Network node on ' + p.pin}.`);
      });
      const hasHub = netParts.some((p) => p.type === 'switch' || p.type === 'l3switch' || p.type === 'router' || p.type === 'hub');
      if (netParts.length >= 2 && !hasHub) {
        lines.push(`• Direct link: ${netParts[0].label} ↔ ${netParts[1].label} via Cat5e/Cat6 cable (or add an L2 Switch / Cisco Router to connect multiple devices).`);
      }
      if (next.board && !/esp32/i.test(next.board)) {
        lines.push(`• Note: ${next.board} has no built-in Wi-Fi/Ethernet; use an ESP32-DevKit or an Ethernet shield to connect it to ${netParts[0].label}.`);
      }
    }
    if (wiring.errors.length || wiring.warnings.length) {
      lines.push('**Wiring Checks:**');
      wiring.errors.forEach((e) => lines.push(`• Error: ${e.message}`));
      wiring.warnings.forEach((w) => lines.push(`• Warning: ${w.message}`));
    }
    return { circuit: next, summary: lines.join('\n') };
  }

  if (/\bmega\b/.test(lower)) {
    next.board = 'Arduino Mega 2560';
    changes.push('Selected Arduino Mega 2560');
  } else if (/\b(stm32|bluepill)\b/.test(lower)) {
    next.board = 'STM32 BluePill';
    changes.push('Selected STM32 BluePill');
  } else if (/\b(arduino|srduino|uno)\b/.test(lower) && !/\bnano\b/.test(lower)) {
    next.board = 'Arduino Uno';
    changes.push('Selected Arduino Uno');
  } else if (/\bnano\b/.test(lower)) {
    next.board = 'Arduino Nano';
    changes.push('Selected Arduino Nano');
  } else if (/\besp32\b/.test(lower)) {
    next.board = 'ESP32-DevKit';
    changes.push('Selected ESP32-DevKit');
  } else if (/\bpico\b/.test(lower)) {
    next.board = 'Raspberry Pi Pico';
    changes.push('Selected Raspberry Pi Pico');
  } else if (!next.board && !/\b(router|switch|l3|multilayer|hub|repeater|printer|ip phone|voip|access point|ap|firewall|server|pc|host|workstation|cloud|wan|internet|modem|gateway)\b/.test(lower)) {
    next.board = 'Arduino Uno';
    changes.push('Added Arduino Uno');
  }

  const isArduino = /arduino/i.test(next.board);
  const tempMatch = lower.match(/(\d+(?:\.\d+)?)\s*°?\s*c\b/);
  const threshold = tempMatch ? Number(tempMatch[1]) : 30;
  const wantBlink = /\b(blink|flash|pulse)\b/.test(lower);
  const wantGreen = /\bgreen\b/.test(lower);
  const wantBlue = /\bblue\b/.test(lower);
  const wantYellow = /\b(yellow|amber|gold)\b/.test(lower);
  const ledColor = wantGreen ? '#7fb069' : wantBlue ? '#58a6ff' : wantYellow ? '#d4a359' : '#ff5a4f';

  const ensurePart = (matchFn, factory) => {
    const existing = next.parts.find(matchFn);
    if (existing) return existing;
    const pos = nextFreePos(next.parts);
    const created = { ...factory(), x: pos.x, y: pos.y };
    next.parts.push(created);
    return created;
  };

  let lastInput = null;

  if (/\b(ir|infrared)\b/.test(lower)) {
    const pin = isArduino ? 'D2' : 'GPIO 13';
    lastInput = ensurePart(
      (p) => p.id === 'ir1' || /\bir\b/i.test(p.label),
      () => ({ id: 'ir1', type: 'sensor', label: 'IR Sensor', pin, triggered: false })
    );
    changes.push(`IR Sensor (${lastInput.pin})`);
  }

  if (/\b(ultrasonic|hc-sr04|distance|ldr|light|pir|motion|soil|gas|mq)\b/.test(lower)) {
    const m = lower.match(/\b(ultrasonic|hc-sr04|distance|ldr|light|pir|motion|soil|gas|mq)\b/)[1];
    const label = `${m.toUpperCase()} Sensor`;
    const pin = isArduino ? `D${next.parts.length + 3}` : `GPIO ${14 + next.parts.length}`;
    lastInput = ensurePart(
      (p) => p.label.toLowerCase() === label.toLowerCase(),
      () => ({ id: `sens_${Date.now()}`, type: 'sensor', label, pin, triggered: false })
    );
    changes.push(`${label} (${lastInput.pin})`);
  }

  if (/\btemp|temperature|dht\b/.test(lower)) {
    const pin = isArduino ? 'A0' : 'GPIO 34';
    lastInput = ensurePart(
      (p) => p.type === 'temp',
      () => ({ id: 'temp1', type: 'temp', label: 'Temp Sensor', pin, value: 24 })
    );
    changes.push(`Temp Sensor (${lastInput.pin})`);
  }

  if (/\b(push\s*button|button|tactile\s*switch)\b/.test(lower)) {
    const pin = isArduino ? 'D4' : 'GPIO 4';
    lastInput = ensurePart(
      (p) => p.type === 'button',
      () => ({ id: 'btn1', type: 'button', label: 'Push Button', pin, pressed: false })
    );
    changes.push(`Push Button (${lastInput.pin})`);
  }

  if (/\bpot|potentiometer|knob|dial\b/.test(lower)) {
    const pin = isArduino ? 'A1' : 'GPIO 35';
    lastInput = ensurePart(
      (p) => p.type === 'pot',
      () => ({ id: 'pot1', type: 'pot', label: 'Potentiometer', pin, value: 50 })
    );
    changes.push(`Potentiometer (${lastInput.pin})`);
  }

  const tempInput = next.parts.find((p) => p.type === 'temp');
  const inputSource = (tempMatch && tempInput)
    ? tempInput
    : (lastInput || next.parts.find((p) => ['temp', 'button', 'sensor', 'pot'].includes(p.type)));
  const explicitOp = /\b(below|under|less than)\b|<(?!=)/.test(lower)
    ? '<'
    : /\b(above|over|greater than|exceeds|exceed)\b|>(?!=)/.test(lower)
      ? '>'
      : /\b(equal|equals)\b|==/.test(lower)
        ? '=='
        : null;
  const ruleOp = (src) => explicitOp || (src.type === 'temp' || src.type === 'pot' ? '>' : '==');

  if (/\b(bulb|lamp|light bulb|relay)\b/.test(lower)) {
    const pin = isArduino ? 'D7' : 'GPIO 26';
    const bulb = ensurePart(
      (p) => p.type === 'bulb',
      () => ({ id: 'bulb1', type: 'bulb', label: 'Bulb / Relay', pin, active: false })
    );
    changes.push(`Bulb / Relay (${bulb.pin})`);
    if (inputSource) {
      next.rules = next.rules.filter((r) => r.targetId !== bulb.id);
      next.rules.push({
        id: `r_bulb_${Date.now()}`,
        inputId: inputSource.id,
        op: ruleOp(inputSource),
        threshold: inputSource.type === 'temp' ? threshold : 1,
        targetId: bulb.id,
        action: 'on',
        label: `Switch Bulb ON when ${inputSource.label} triggers`,
      });
    }
  }

  if (/\bled\b/.test(lower)) {
    const pin = isArduino ? 'D13' : 'GPIO 2';
    const led = ensurePart(
      (p) => p.type === 'led',
      () => ({ id: 'led1', type: 'led', label: 'Status LED', pin, color: ledColor, active: false })
    );
    if (wantGreen || wantBlue || wantYellow || /\bred\b/.test(lower)) led.color = ledColor;
    changes.push(`LED (${led.pin})`);
    if (inputSource) {
      next.rules = next.rules.filter((r) => r.targetId !== led.id);
      next.rules.push({
        id: `r_led_${Date.now()}`,
        inputId: inputSource.id,
        op: ruleOp(inputSource),
        threshold: inputSource.type === 'temp' ? threshold : 1,
        targetId: led.id,
        action: wantBlink ? 'blink' : 'on',
        label: `${wantBlink ? 'Blink' : 'Turn ON'} LED on ${inputSource.label}`,
      });
    }
  }

  if (/\bbuzzer\b/.test(lower)) {
    const pin = isArduino ? 'D5' : 'GPIO 5';
    const buz = ensurePart(
      (p) => p.type === 'buzzer',
      () => ({ id: 'buz1', type: 'buzzer', label: 'Piezo Buzzer', pin, active: false })
    );
    changes.push(`Piezo Buzzer (${buz.pin})`);
    if (inputSource) {
      next.rules = next.rules.filter((r) => r.targetId !== buz.id);
      next.rules.push({
        id: `r_buz_${Date.now()}`,
        inputId: inputSource.id,
        op: ruleOp(inputSource),
        threshold: inputSource.type === 'temp' ? threshold : 1,
        targetId: buz.id,
        action: 'on',
        label: `Sound Buzzer on ${inputSource.label}`,
      });
    }
  }

  if (/\bservo\b/.test(lower)) {
    const pin = isArduino ? 'D9' : 'GPIO 18';
    const srv = ensurePart(
      (p) => p.type === 'servo',
      () => ({ id: 'srv1', type: 'servo', label: 'Micro Servo', pin, angle: 0 })
    );
    changes.push(`Micro Servo (${srv.pin})`);
    if (inputSource) {
      next.rules = next.rules.filter((r) => r.targetId !== srv.id);
      next.rules.push({
        id: `r_srv_${Date.now()}`,
        inputId: inputSource.id,
        op: ruleOp(inputSource),
        threshold: inputSource.type === 'temp' ? threshold : 1,
        targetId: srv.id,
        action: 'angle90',
        label: `Rotate Servo 90° on ${inputSource.label}`,
      });
    }
  }

  if (/\bmotor\b/.test(lower)) {
    const pin = isArduino ? 'D6' : 'GPIO 19';
    const mot = ensurePart(
      (p) => p.type === 'motor',
      () => ({ id: 'mot1', type: 'motor', label: 'DC Motor', pin, active: false })
    );
    changes.push(`DC Motor (${mot.pin})`);
    if (inputSource) {
      next.rules = next.rules.filter((r) => r.targetId !== mot.id);
      next.rules.push({
        id: `r_mot_${Date.now()}`,
        inputId: inputSource.id,
        op: ruleOp(inputSource),
        threshold: inputSource.type === 'temp' ? threshold : 1,
        targetId: mot.id,
        action: 'on',
        label: `Spin DC Motor on ${inputSource.label}`,
      });
    }
  }

  if (/\b(lcd|16x2)\b/.test(lower)) {
    const lcd = ensurePart(
      (p) => p.type === 'lcd',
      () => ({ id: 'lcd1', type: 'lcd', label: '16x2 LCD', pin: 'I2C 0x27', active: true })
    );
    changes.push(`16x2 LCD (${lcd.pin})`);
  }

  if (/\b(oled|ssd1306)\b/.test(lower)) {
    const oled = ensurePart(
      (p) => p.type === 'oled',
      () => ({ id: 'oled1', type: 'oled', label: '0.96" OLED', pin: 'I2C 0x3C', active: true })
    );
    changes.push(`0.96" OLED (${oled.pin})`);
  }

  const netSpecs = [
    { re: /\brouter\b/, type: 'router', id: 'rtr1', label: 'Cisco Router', pin: 'Gi0/0' },
    { re: /\b(l3\s*switch|multilayer|3560)\b/, type: 'l3switch', id: 'l3sw1', label: 'L3 Switch', pin: 'Gi0/1' },
    { re: /\bswitch\b/, type: 'switch', id: 'sw1', label: 'L2 Switch', pin: 'Fa0/1' },
    { re: /\b(hub|repeater)\b/, type: 'hub', id: 'hub1', label: 'Ethernet Hub', pin: 'Eth0' },
    { re: /\b(access point|ap|wi-fi|wifi)\b/, type: 'ap', id: 'ap1', label: 'Access Point', pin: 'WLAN0' },
    { re: /\bfirewall\b/, type: 'firewall', id: 'fw1', label: 'Firewall', pin: 'Eth0' },
    { re: /\bserver\b/, type: 'server', id: 'srv_net1', label: 'App Server', pin: 'NIC0' },
    { re: /\b(pc|host|workstation|laptop|computer)\b/, type: 'pc', id: 'pc1', label: 'PC Host', pin: 'Eth0' },
    { re: /\bprinter\b/, type: 'printer', id: 'prt1', label: 'Net Printer', pin: 'Eth0' },
    { re: /\b(ip\s*phone|voip)\b/, type: 'ipphone', id: 'phn1', label: 'IP Phone', pin: 'SW/PC' },
    { re: /\b(cloud|wan|internet|isp)\b/, type: 'cloud', id: 'cld1', label: 'WAN Cloud', pin: 'WAN' },
    { re: /\b(modem|gateway)\b/, type: 'modem', id: 'mdm1', label: 'Fiber Modem', pin: 'PON0' },
  ];
  for (const spec of netSpecs) {
    if (spec.re.test(lower)) {
      const node = ensurePart(
        (p) => p.type === spec.type,
        () => ({ id: spec.id, type: spec.type, label: spec.label, pin: spec.pin, active: true })
      );
      changes.push(`${node.label} (${node.pin})`);
    }
  }

  const pinNum = (pinStr) => String(pinStr || '').replace(/^(D|GPIO\s*)/i, '');
  const hasServo = next.parts.some((p) => p.type === 'servo');
  const setupLines = [];
  const loopLines = [];
  for (const p of next.parts) {
    const pn = pinNum(p.pin);
    if (['led', 'bulb', 'buzzer', 'motor'].includes(p.type)) {
      setupLines.push(`  pinMode(${pn}, OUTPUT);`);
    } else if (p.type === 'button') {
      setupLines.push(`  pinMode(${pn}, INPUT_PULLUP);`);
    } else if (p.type === 'sensor') {
      setupLines.push(`  pinMode(${pn}, INPUT);`);
    } else if (p.type === 'servo') {
      setupLines.push(`  servo_${p.id}.attach(${pn});`);
    }
  }
  for (const r of next.rules) {
    const inp = next.parts.find((p) => p.id === r.inputId);
    const tgt = next.parts.find((p) => p.id === r.targetId);
    if (!inp || !tgt) continue;
    const inPin = pinNum(inp.pin);
    const outPin = pinNum(tgt.pin);
    const readExpr =
      inp.type === 'button'
        ? `(digitalRead(${inPin}) == LOW ? 1 : 0)`
        : inp.type === 'sensor'
          ? `digitalRead(${inPin})`
          : inp.type === 'temp'
            ? `(analogRead(${inPin}) * (5.0 / 1023.0) * 100.0)`
            : `map(analogRead(${inPin}), 0, 1023, 0, 100)`;
    const cond = `${readExpr} ${r.op} ${Number(r.threshold)}`;
    if (tgt.type === 'servo') {
      loopLines.push(`  servo_${tgt.id}.write((${cond}) ? 90 : 0);`);
    } else if (r.action === 'blink') {
      loopLines.push(`  if (${cond}) { digitalWrite(${outPin}, HIGH); delay(250); digitalWrite(${outPin}, LOW); delay(250); } else { digitalWrite(${outPin}, LOW); }`);
    } else {
      loopLines.push(`  digitalWrite(${outPin}, (${cond}) ? HIGH : LOW);`);
    }
  }
  next.firmware = [
    `// ${next.board || 'Board'} · Kestryn Circuit Lab (Visual Prototype)`,
    ...(hasServo ? ['#include <Servo.h>', ...next.parts.filter((p) => p.type === 'servo').map((p) => `Servo servo_${p.id};`)] : []),
    ...next.rules.map((r) => `// Rule: ${r.label}`),
    'void setup() {',
    '  Serial.begin(115200);',
    ...setupLines,
    '}',
    '',
    'void loop() {',
    ...(loopLines.length ? loopLines : ['  // Add components and rules to generate loop logic']),
    '  delay(100);',
    '}',
  ].join('\n');

  return {
    circuit: next,
    summary: changes.length ? changes.join(' · ') : `Updated ${next.board} circuit.`,
  };
}

export async function runCircuitCommandWithAgent({ store, circuit, command }) {
  const baseCircuit = circuit || createDefaultCircuit();
  const route = store ? resolveRoute({ prompt: command, bot: { routingMode: 'auto', preferredTier: 'fast' }, store }) : { simulated: true };
  const isQuestion =
    /\b(how|explain|why|what|describe|teach|walk\s*through)\b|\?/i.test(command) &&
    !/\b(add|remove|delete|blink|set|use|make|build|create|wire|connect)\b/i.test(command);

  if (!route.simulated && store) {
    try {
      if (isQuestion) {
        const qaRes = await invokeModel({
          store,
          bot: { id: 'circuit-lab', name: 'Circuit Lab' },
          route,
          systemPrompt: 'You are an expert electronics & networking instructor. Answer the user clearly and concisely based on their current circuit/network topology JSON. Reply in plain text (no JSON wrapper).',
          summary: '',
          messages: [{ role: 'user', content: `Current circuit/topology:\n${JSON.stringify(baseCircuit)}\n\nQuestion: ${command}` }],
          tools: [],
        });
        const text = String(qaRes.content || '').trim();
        if (text) return { circuit: baseCircuit, summary: text };
      }
      const systemPrompt = [
        'You are an expert electronics & networking instructor and circuit designer.',
        'If the user asks how to wire or how the circuit works, keep the existing circuit unchanged and put a clear, detailed step-by-step wiring & working explanation in "summary".',
        'Otherwise update the circuit JSON and Arduino/ESP32 firmware.',
        'Return ONLY valid JSON with keys: board, boardPos, parts, rules, firmware, summary.',
        'Preserve existing x,y coordinates on parts and assign distinct x (50..500), y (40..250) to new parts.',
        'Supported part types: led, bulb, temp, button, buzzer, servo, motor, pot, sensor, lcd, oled, router, switch, l3switch, hub, ap, firewall, server, pc, printer, ipphone, cloud, modem.',
        'Each rule: { id, inputId, op (">" | "<" | "=="), threshold (number, 1 for triggered/pressed), targetId, action ("on" | "blink" | "angle90"), label }.',
      ].join(' ');
      const res = await invokeModel({
        store,
        bot: { id: 'circuit-lab', name: 'Circuit Lab' },
        route,
        systemPrompt,
        summary: '',
        messages: [{ role: 'user', content: `Current circuit:\n${JSON.stringify(baseCircuit)}\n\nUser command: ${command}` }],
        tools: [],
      });
      const raw = String(res.content || '');
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (parsed && Array.isArray(parsed.parts) && Array.isArray(parsed.rules)) {
          const allowedTypes = new Set([
            'led', 'bulb', 'temp', 'button', 'buzzer', 'servo', 'motor', 'pot', 'sensor',
            'lcd', 'oled', 'router', 'switch', 'l3switch', 'hub', 'ap', 'firewall',
            'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem',
          ]);
          const cleanParts = parsed.parts
            .filter((p) => p && typeof p === 'object' && allowedTypes.has(String(p.type || '')))
            .slice(0, 48)
            .map((p, idx) => {
              const rawCol = String(p.color || '#ff5a4f').trim();
              return {
                ...p,
                id: String(p.id || `part_${idx + 1}`).slice(0, 40),
                type: String(p.type),
                label: String(p.label || p.type).slice(0, 60),
                pin: String(p.pin || 'D2').slice(0, 24),
                ...(p.color ? { color: /^#[0-9a-f]{3,8}$/i.test(rawCol) ? rawCol : '#ff5a4f' } : {}),
                ...(Number.isFinite(Number(p.x)) ? { x: Math.max(0, Math.min(600, Number(p.x))) } : {}),
                ...(Number.isFinite(Number(p.y)) ? { y: Math.max(0, Math.min(300, Number(p.y))) } : {}),
              };
            });
          const cleanRules = parsed.rules
            .filter((r) => r && typeof r === 'object')
            .slice(0, 48)
            .map((r, idx) => ({
              id: String(r.id || `rule_${idx + 1}`).slice(0, 40),
              inputId: String(r.inputId || '').slice(0, 40),
              op: ['>', '<', '=='].includes(r.op) ? r.op : '==',
              threshold: Number.isFinite(Number(r.threshold)) ? Number(r.threshold) : 1,
              targetId: String(r.targetId || '').slice(0, 40),
              action: ['on', 'blink', 'angle90'].includes(r.action) ? r.action : 'on',
              label: String(r.label || '').slice(0, 80),
            }));
          return {
            circuit: {
              board: String(parsed.board || baseCircuit.board || '').slice(0, 60),
              boardPos: parsed.boardPos && Number.isFinite(Number(parsed.boardPos.x)) && Number.isFinite(Number(parsed.boardPos.y))
                ? { x: Math.max(0, Math.min(540, Number(parsed.boardPos.x))), y: Math.max(0, Math.min(240, Number(parsed.boardPos.y))) }
                : (baseCircuit.boardPos || { x: 250, y: 95 }),
              parts: cleanParts,
              rules: cleanRules,
              firmware: String(parsed.firmware || baseCircuit.firmware || ''),
            },
            summary: String(parsed.summary || 'Updated circuit via AI agent.'),
          };
        }
      }
    } catch {
      // fall back to local deterministic parser below
    }
  }
  const localOut = applyCircuitCommandLocal(baseCircuit, command);
  return {
    ...localOut,
    summary: `[Offline template] ${localOut.summary}`,
  };
}

export function saveCircuitToWorkspace(workspaceRoot, circuit, { overwrite = false } = {}) {
  const { resolved: jsonPath, rel: jsonRel } = resolveSafePath(workspaceRoot, 'circuit.json');
  const { resolved: inoPath, rel: inoRel } = resolveSafePath(workspaceRoot, 'sketch.ino');
  const existing = [];
  if (fs.existsSync(jsonPath)) existing.push(jsonRel);
  if (fs.existsSync(inoPath)) existing.push(inoRel);
  if (existing.length > 0 && !overwrite) {
    return { ok: false, needsConfirm: true, existing };
  }
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(circuit, null, 2), 'utf8');
  fs.writeFileSync(inoPath, String(circuit?.firmware || ''), 'utf8');
  return { ok: true, files: [jsonRel, inoRel] };
}

const NET_TYPES = new Set(['router', 'switch', 'l3switch', 'hub', 'ap', 'firewall', 'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem']);
const BOARD_3V3 = /esp32|pico|stm32|bluepill/i;

export function checkCircuitWiring(circuit) {
  const errors = [];
  const warnings = [];
  const parts = Array.isArray(circuit?.parts) ? circuit.parts : [];
  const hwParts = parts.filter((p) => !NET_TYPES.has(p.type));

  if (hwParts.length > 0 && !circuit?.board) {
    errors.push({
      id: 'missing-board',
      message: 'Electronic components are placed without a microcontroller board.',
      fixCommand: 'Add Arduino Uno',
    });
  }

  const pinMap = new Map();
  for (const p of hwParts) {
    const pin = String(p.pin || '').trim();
    if (!pin) continue;
    if (/^I2C\s/i.test(pin)) continue;
    if (pinMap.has(pin)) {
      const other = pinMap.get(pin);
      errors.push({
        id: `pin-conflict-${p.id}`,
        message: `Pin conflict on ${pin}: ${other.label} and ${p.label} share the same pin.`,
        fixLabel: `Move ${p.label} to a free pin`,
        partId: p.id,
      });
    } else {
      pinMap.set(pin, p);
    }
  }

  const is3v3 = BOARD_3V3.test(circuit?.board || '');
  for (const p of hwParts) {
    if (p.vcc === 'Unconnected') {
      errors.push({
        id: `vcc-open-${p.id}`,
        message: `${p.label} VCC is unconnected — set VCC to ${is3v3 ? '3.3V' : '5V'} in the component settings.`,
        partId: p.id,
      });
    }
    if (p.gnd === 'Unconnected') {
      errors.push({
        id: `gnd-open-${p.id}`,
        message: `${p.label} GND is unconnected — connect Ground to GND in the component settings.`,
        partId: p.id,
      });
    }
    if (p.type === 'led' && (!p.resistor || /^(none|0(\s*Ω)?)$/i.test(String(p.resistor).trim()))) {
      warnings.push({
        id: `led-resistor-${p.id}`,
        message: `${p.label} (${p.pin}) has no series current-limiting resistor set (recommended: 220 Ω to protect GPIO).`,
        partId: p.id,
        fixField: { key: 'resistor', value: '220 Ω' },
      });
    }
    if (is3v3 && (/ultra|hc-sr04/i.test(p.label || '') || p.type === 'lcd') && !p.levelShifter) {
      warnings.push({
        id: `voltage-${p.id}`,
        message: `${p.label} typically uses 5V logic while ${circuit.board} is 3.3V — add a logic-level shifter or voltage divider on Echo/SDA/SCL.`,
        partId: p.id,
        fixField: { key: 'levelShifter', value: '3.3V-5V Bi-Dir' },
      });
    }
    if ((p.type === 'motor' || p.type === 'bulb') && (!p.driver || /^none$/i.test(String(p.driver).trim()))) {
      warnings.push({
        id: `driver-${p.id}`,
        message: `${p.label} (${p.pin}) draws more current than an MCU pin (40 mA max) — drive it via an NPN transistor, MOSFET, or 5V relay module.`,
        partId: p.id,
        fixField: { key: 'driver', value: 'MOSFET / 5V Relay' },
      });
    }
  }

  let estimatedMa = circuit?.board ? 45 : 0;
  for (const p of hwParts) {
    if (p.type === 'led') estimatedMa += 15;
    else if (p.type === 'buzzer') estimatedMa += 25;
    else if (p.type === 'servo') estimatedMa += 120;
    else if (p.type === 'lcd') estimatedMa += 35;
    else if (p.type === 'temp' || p.type === 'sensor') estimatedMa += 5;
  }
  if (estimatedMa > 200) {
    warnings.push({
      id: 'power-budget',
      message: `Estimated circuit current is ~${estimatedMa} mA — consider an external 5V regulator for servos/displays.`,
    });
  }

  return { ok: errors.length === 0, errors, warnings, estimatedMa };
}

const E24_RESISTORS = [100, 120, 150, 180, 220, 270, 330, 390, 470, 560, 680, 820, 1000, 1500, 2200];

export function calculateLedResistor(supplyV = 5, vf = 2.0, targetMa = 15) {
  const vs = Math.max(0.5, Number(supplyV) || 5);
  const vled = Math.max(0, Math.min(vs - 0.1, Number(vf) || 2.0));
  const ma = Math.max(1, Number(targetMa) || 15);
  const exactOhms = (vs - vled) / (ma / 1000);
  const standardOhms = E24_RESISTORS.find((r) => r >= exactOhms) || Math.ceil(exactOhms);
  return {
    exactOhms: Math.round(exactOhms),
    standardOhms,
    label: `${standardOhms} Ω`,
  };
}

function parseIp4(ip) {
  const m = String(ip || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return null;
  return octets;
}

export function simulateNetworkConnectivity(circuit) {
  const parts = Array.isArray(circuit?.parts) ? circuit.parts : [];
  const netParts = parts.filter((p) => NET_TYPES.has(p.type));
  if (netParts.length === 0) {
    return { ok: false, summary: 'No networking devices in topology.', logs: ['[NET] Add a Router, Switch, or Host to run ping/connectivity trace.'], hops: [] };
  }

  const logs = [];
  const ipSeen = new Map();
  let issues = 0;

  const routers = netParts.filter((p) => ['router', 'firewall', 'l3switch'].includes(p.type));
  const switches = netParts.filter((p) => ['switch', 'hub', 'ap', 'l3switch'].includes(p.type));
  const endpoints = netParts.filter((p) => ['pc', 'server', 'printer', 'ipphone'].includes(p.type));

  for (const p of netParts) {
    if (/down/i.test(String(p.linkStatus || ''))) {
      issues++;
      logs.push(`[LINK DOWN] ${p.label} (${p.pin || 'eth0'}) interface is administratively down.`);
    }
    const ip = String(p.ip || '').trim();
    if (ip && !/^dhcp$/i.test(ip)) {
      if (!parseIp4(ip)) {
        issues++;
        logs.push(`[IP ERROR] ${p.label} has invalid IPv4 address "${ip}".`);
      } else if (ipSeen.has(ip)) {
        issues++;
        logs.push(`[IP CONFLICT] Duplicate IP ${ip} on ${ipSeen.get(ip)} and ${p.label}.`);
      } else {
        ipSeen.set(ip, p.label);
      }
    }
  }

  if (routers.length === 0) {
    issues++;
    logs.push('[ROUTING] No Gateway Router / L3 Switch found — intra-LAN L2 switching only, WAN unreachable.');
  }
  if (switches.length === 0 && endpoints.length > 1) {
    issues++;
    logs.push('[TOPOLOGY] Multiple hosts present without a Switch/Hub — add an L2 Switch.');
  }

  const gw = routers[0];
  const gwIp = gw?.ip && parseIp4(gw.ip) ? gw.ip : '192.168.1.1';
  const hops = [];
  for (const ep of endpoints) {
    const epIp = ep.ip || 'DHCP';
    if (/down/i.test(String(ep.linkStatus || ''))) {
      logs.push(`PING ${ep.label} (${epIp}) -> ${gwIp}: Request timed out (link down).`);
      continue;
    }
    if (switches.length > 0 && gw && !/down/i.test(String(gw.linkStatus || ''))) {
      hops.push({ from: ep.label, via: switches[0].label, to: gw.label });
      logs.push(`PING ${ep.label} (${epIp}) -> ${switches[0].label} (VLAN ${ep.vlan || 1}) -> ${gw.label} (${gwIp}): 2 hops, 1.2ms, 0% loss`);
    } else if (gw) {
      hops.push({ from: ep.label, to: gw.label });
      logs.push(`PING ${ep.label} (${epIp}) -> ${gw.label} (${gwIp}): 1 hop, 0.8ms, 0% loss`);
    }
  }

  const ok = issues === 0 && logs.length > 0;
  return {
    ok,
    summary: ok
      ? `Connectivity OK (${netParts.length} devices, ${hops.length} verified paths)`
      : `Connectivity check found ${issues} issue(s)`,
    logs,
    hops,
  };
}

export function buildPartsAndWiringGuide(circuit) {
  const bom = [];
  const steps = [];
  const board = circuit?.board || '';
  if (board) {
    bom.push(`1× ${board} (with USB cable)`);
    bom.push('1× Breadboard + Male-to-Male / Male-to-Female jumper wires');
  }
  const parts = Array.isArray(circuit?.parts) ? circuit.parts : [];
  for (const p of parts) {
    if (NET_TYPES.has(p.type)) {
      bom.push(`1× ${p.label} (${p.pin})`);
      steps.push(`Connect ${p.label} interface ${p.pin} via Cat5e/Cat6 patch cable to switch/router.`);
      continue;
    }
    if (p.type === 'led') {
      const res = p.resistor || '220 Ω';
      bom.push(`1× ${p.label} + 1× ${res} resistor`);
      steps.push(`Connect ${board || 'MCU'} ${p.pin} → ${res} resistor → ${p.label} anode (+); connect cathode (−) to GND.`);
    } else if (p.type === 'button') {
      bom.push(`1× ${p.label} (momentary tactile switch)`);
      steps.push(`Connect one side of ${p.label} to ${board || 'MCU'} ${p.pin} and the opposite diagonal leg to GND (INPUT_PULLUP).`);
    } else if (p.type === 'temp') {
      bom.push(`1× ${p.model || 'DHT22'} Temperature Sensor`);
      steps.push(`Connect ${p.label} VCC → ${BOARD_3V3.test(board) ? '3.3V' : '5V'}, GND → GND, DATA → ${board || 'MCU'} ${p.pin}.`);
    } else if (p.type === 'servo') {
      bom.push(`1× SG90 Micro Servo`);
      steps.push(`Connect Servo Signal (orange) → ${board || 'MCU'} ${p.pin}, VCC (red) → 5V, GND (brown) → GND.`);
    } else if (p.type === 'motor' || p.type === 'bulb') {
      bom.push(`1× ${p.label} + 1× MOSFET/Relay driver + Flyback diode`);
      steps.push(`Connect ${board || 'MCU'} ${p.pin} → driver input; power ${p.label} from external 5V/12V supply sharing common GND.`);
    } else {
      bom.push(`1× ${p.label}`);
      steps.push(`Connect ${p.label} signal pin → ${board || 'MCU'} ${p.pin}, VCC → ${p.vcc || (BOARD_3V3.test(board) ? '3.3V' : '5V')}, GND → ${p.gnd || 'GND'}.`);
    }
  }
  return { bom, steps };
}

export function evaluateFirmwareTick(circuit, { blinkPhase = false } = {}) {
  const parts = Array.isArray(circuit?.parts) ? circuit.parts : [];
  const firmware = String(circuit?.firmware || '');
  const serialLines = [];
  const pinAlias = (pinStr) => String(pinStr || '').replace(/^(D|GPIO\s*)/i, '').trim();
  const byPin = new Map();
  for (const p of parts) {
    byPin.set(pinAlias(p.pin), p);
    byPin.set(String(p.pin || '').trim(), p);
    if (['led', 'buzzer', 'bulb', 'motor'].includes(p.type)) p.active = false;
    if (p.type === 'servo') p.angle = 0;
  }

  // Extract loop() body from actual C++ firmware if it contains digitalWrite/servo.write
  const loopMatch = firmware.match(/void\s+loop\s*\(\s*\)\s*\{([\s\S]*)\}/);
  const loopBody = loopMatch ? loopMatch[1] : firmware;
  const hasRealIo = /\b(digitalWrite|servo_\w+\.write)\s*\(/.test(loopBody);

  const readPinValue = (pinToken) => {
    const p = byPin.get(pinToken.trim());
    if (!p) return 0;
    if (p.type === 'button') return p.pressed ? 1 : 0;
    if (p.type === 'sensor') return p.triggered ? 1 : 0;
    return Number(p.value ?? 0);
  };

  const evalExpr = (expr) => {
    let e = String(expr || '').trim();
    e = e.replace(/\(digitalRead\(([^)]+)\)\s*==\s*LOW\s*\?\s*1\s*:\s*0\)/g, (_, pin) => String(readPinValue(pin)));
    e = e.replace(/digitalRead\(([^)]+)\)/g, (_, pin) => String(readPinValue(pin)));
    e = e.replace(/\(analogRead\(([^)]+)\)\s*\*\s*\(5\.0\s*\/\s*1023\.0\)\s*\*\s*100\.0\)/g, (_, pin) => String(readPinValue(pin)));
    e = e.replace(/map\(analogRead\(([^)]+)\),\s*0,\s*1023,\s*0,\s*100\)/g, (_, pin) => String(readPinValue(pin)));
    e = e.replace(/analogRead\(([^)]+)\)/g, (_, pin) => String(readPinValue(pin)));
    const cmp = e.match(/^\(?(-?\d+(?:\.\d+)?)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)\)?$/);
    if (!cmp) return false;
    const a = Number(cmp[1]);
    const b = Number(cmp[3]);
    switch (cmp[2]) {
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
      case '==': return a === b;
      case '!=': return a !== b;
      default: return false;
    }
  };

  let mode = 'draft';
  if (hasRealIo) {
    mode = 'firmware';
    for (const rawLine of loopBody.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('//')) continue;
      // if (cond) { digitalWrite(pin, HIGH); ... digitalWrite(pin, LOW); ... }
      const ifBlink = line.match(/^if\s*\((.+?)\)\s*\{\s*digitalWrite\(([^,]+),\s*HIGH\);\s*delay\(\d+\);\s*digitalWrite\([^,]+,\s*LOW\);/);
      if (ifBlink) {
        const tgt = byPin.get(ifBlink[2].trim());
        if (tgt) tgt.active = evalExpr(ifBlink[1]) ? blinkPhase : false;
        continue;
      }
      // digitalWrite(pin, (cond) ? HIGH : LOW);
      const ternWrite = line.match(/^digitalWrite\(([^,]+),\s*\((.+)\)\s*\?\s*HIGH\s*:\s*LOW\);/);
      if (ternWrite) {
        const tgt = byPin.get(ternWrite[1].trim());
        if (tgt) tgt.active = evalExpr(ternWrite[2]);
        continue;
      }
      // servo_id.write((cond) ? 90 : 0);
      const ternServo = line.match(/^servo_(\w+)\.write\(\((.+)\)\s*\?\s*(\d+)\s*:\s*(\d+)\);/);
      if (ternServo) {
        const tgt = parts.find((p) => p.id === ternServo[1]);
        if (tgt) tgt.angle = evalExpr(ternServo[2]) ? Number(ternServo[3]) : Number(ternServo[4]);
        continue;
      }
      // Direct digitalWrite(pin, HIGH/LOW);
      const directWrite = line.match(/^digitalWrite\(([^,]+),\s*(HIGH|LOW)\);/);
      if (directWrite) {
        const tgt = byPin.get(directWrite[1].trim());
        if (tgt) tgt.active = directWrite[2] === 'HIGH';
      }
      const serialPrint = line.match(/^Serial\.println\("([^"]*)"\);/);
      if (serialPrint) serialLines.push(serialPrint[1]);
    }
  } else if (Array.isArray(circuit?.rules) && circuit.rules.length > 0) {
    mode = 'rules';
    const partsById = new Map(parts.map((p) => [p.id, p]));
    for (const r of circuit.rules) {
      const inp = partsById.get(r.inputId);
      const tgt = partsById.get(r.targetId);
      if (!inp || !tgt) continue;
      const val = inp.type === 'button' ? (inp.pressed ? 1 : 0) : inp.type === 'sensor' ? (inp.triggered ? 1 : 0) : Number(inp.value ?? 0);
      const cond = r.op === '>' ? val > Number(r.threshold) : r.op === '<' ? val < Number(r.threshold) : val === Number(r.threshold);
      if (cond) {
        if (r.action === 'blink') tgt.active = blinkPhase;
        else if (r.action === 'on') tgt.active = true;
        else if (r.action === 'angle90') tgt.angle = 90;
      }
    }
  }

  return { mode, serialLines };
}

export function getCircuitTemplate(name) {
  const key = String(name || '').toLowerCase();
  const hydrateSafeDefaults = (c) => {
    const vccVal = BOARD_3V3.test(c?.board || '') ? '3.3V' : '5V';
    for (const p of c?.parts || []) {
      if (p.type === 'led' && !p.resistor) p.resistor = '220 Ω';
      if ((p.type === 'motor' || p.type === 'bulb') && !p.driver) p.driver = 'MOSFET / 5V Relay';
      if (!p.vcc) p.vcc = vccVal;
      if (!p.gnd) p.gnd = 'GND';
    }
    return c;
  };
  if (key === 'temperature-alarm') {
    return hydrateSafeDefaults(
      applyCircuitCommandLocal(
        createDefaultCircuit(),
        'Use Arduino Uno with Temp Sensor and blink red LED and sound buzzer when temp > 30C'
      ).circuit
    );
  }
  if (key === 'plant-watering') {
    return hydrateSafeDefaults(
      applyCircuitCommandLocal(
        createDefaultCircuit(),
        'Use Arduino Uno with soil sensor and DC motor and green LED when soil triggers'
      ).circuit
    );
  }
  if (key === 'motion-light') {
    return hydrateSafeDefaults(
      applyCircuitCommandLocal(
        createDefaultCircuit(),
        'Use ESP32-DevKit with PIR motion sensor and bulb when motion triggers'
      ).circuit
    );
  }
  if (key === 'office-lan') {
    return {
      board: '',
      boardPos: { x: 250, y: 95 },
      parts: [
        { id: 'net_gw', type: 'router', label: 'Gateway Router', pin: 'Gi0/0', x: 280, y: 55, ip: '192.168.10.1', subnet: '255.255.255.0', gateway: '10.0.0.1', linkStatus: 'Link UP' },
        { id: 'net_fw', type: 'firewall', label: 'Edge Firewall', pin: 'eth0', x: 430, y: 55, ip: '10.0.0.1', subnet: '255.255.255.0', linkStatus: 'Link UP' },
        { id: 'net_sw', type: 'switch', label: 'Core L2 Switch', pin: 'Gi0/1', x: 280, y: 155, vlan: '10', linkStatus: 'Link UP' },
        { id: 'net_srv', type: 'server', label: 'App Server', pin: 'eth0', x: 130, y: 245, ip: '192.168.10.10', subnet: '255.255.255.0', gateway: '192.168.10.1', vlan: '10', linkStatus: 'Link UP' },
        { id: 'net_pc', type: 'pc', label: 'Workstation PC', pin: 'eth0', x: 280, y: 245, ip: '192.168.10.21', subnet: '255.255.255.0', gateway: '192.168.10.1', vlan: '10', linkStatus: 'Link UP' },
        { id: 'net_voip', type: 'ipphone', label: 'IP Phone', pin: 'SW/PC', x: 430, y: 245, ip: '192.168.20.15', subnet: '255.255.255.0', gateway: '192.168.20.1', vlan: '20', linkStatus: 'Link UP' },
      ],
      rules: [],
      firmware: '// Office LAN + Voice VLAN 20 topology\n// Gateway: 192.168.10.1/24 | Trunk: Gi0/1\n',
    };
  }
  return createDefaultCircuit();
}
