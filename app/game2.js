(function() {
  'use strict';

  var _raf2 = null; // SPRINT-28 FIX: track RAF id so startGame2 can cancel the old loop

  // v2.4.2: Internal endGame — sets state so loop2 triggers the gate overlay
  function endGame(gameState, reason) {
    if (g) g.state = 'gameover';
    if (typeof sfx !== 'undefined') { sfx.death(); sfx.stopAmbient(); }
  }

  // ============================================================================
  // GAME STATE
  // ============================================================================

  let g = {
    canvas: null,
    ctx: null,
    active: false,
    goalMet: false,
    startTime: 0,
    score: 0,
    combo: 0,
    comboTimer: 0,
    wave: 1,
    waveProgress: 0,
    waveKilledInWave: 0,
    enemiesPerWave: 3,

    // Player state
    player: {
      x: 60,
      y: 230,
      width: 20,
      height: 14,
      hp: 3,
      maxHp: 5,
      vx: 0,
      vy: 0,
      speed: 3,
      shootTimer: 0,
      specialTimer: 0,
    },

    // Bullets
    playerBullets: [],
    enemyBullets: [],

    // Entities
    enemies: [],
    asteroids: [],
    powerups: [],
    particles: [],

    // Effects
    screenShake: 0,
    screenShakeIntensity: 0,
    lastKillTime: 0,

    // Powerups active on player
    activePowerups: {
      rapid: 0,
      spread: 0,
      laser: 0,
      missile: 0,
      magnet: 0,
      shield: 0,
    },
    shieldHits: 0,

    // Scroll state
    scrollX: 0,
    scrollSpeed: 1.5,
    waveScrollSpeedMultiplier: 1,

    // Spawn timers
    spawnTimer: 0,
    spawnInterval: 90,
    asteroidSpawnTimer: 0,
    asteroidSpawnInterval: 200,
    bossPhase: 0,
    isBossWave: false,
    bossHP: 0,
  };

  // ============================================================================
  // UTILITY: PARTICLE SYSTEM
  // ============================================================================

  function createParticle(x, y, vx, vy, color, life) {
    return {
      x,
      y,
      vx,
      vy,
      color,
      life,
      maxLife: life,
    };
  }

  function burstParticles(x, y, count, color, speed) {
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count;
      const vx = Math.cos(angle) * speed;
      const vy = Math.sin(angle) * speed;
      g.particles.push(createParticle(x, y, vx, vy, color, 30));
    }
  }

  // ============================================================================
  // PLAYER SHIP
  // ============================================================================

  function drawPlayerShip(x, y) {
    const ctx = g.ctx;

    // Main hull (sleek fighter shape, facing right)
    ctx.fillStyle = '#00ffff';
    ctx.shadowColor = '#00ffff';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.moveTo(x + 20, y + 7); // nose
    ctx.lineTo(x + 5, y + 0); // top-left
    ctx.lineTo(x + 10, y + 7); // top-back
    ctx.lineTo(x + 5, y + 14); // bottom-left
    ctx.lineTo(x + 20, y + 7); // back to nose
    ctx.fill();

    // Cockpit
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x + 15, y + 7, 2, 0, Math.PI * 2);
    ctx.fill();

    // Engine flame (animated based on movement)
    const flameLen = 12 + Math.sin(Date.now() * 0.01) * 3;
    const isMoving = g.player.vx !== 0 || g.player.vy !== 0;
    if (isMoving || g.player.shootTimer < 50) {
      ctx.fillStyle = 'rgba(0, 200, 255, 0.8)';
      ctx.beginPath();
      ctx.moveTo(x + 5, y + 4);
      ctx.lineTo(x - flameLen, y + 7);
      ctx.lineTo(x + 5, y + 10);
      ctx.fill();

      ctx.fillStyle = 'rgba(255, 100, 0, 0.6)';
      ctx.beginPath();
      ctx.moveTo(x + 5, y + 5);
      ctx.lineTo(x - flameLen * 0.6, y + 7);
      ctx.lineTo(x + 5, y + 9);
      ctx.fill();
    }

    ctx.shadowColor = 'transparent';
  }

  function updatePlayer() {
    const p = g.player;

    // Movement from keys
    p.vx = 0;
    p.vy = 0;

    if (window.keys['KeyW'] || window.keys['ArrowUp']) p.vy -= p.speed;
    if (window.keys['KeyS'] || window.keys['ArrowDown']) p.vy += p.speed;
    if (window.keys['KeyA'] || window.keys['ArrowLeft']) p.vx -= p.speed;
    if (window.keys['KeyD'] || window.keys['ArrowRight']) p.vx += p.speed;

    // Update position with bounds
    p.x += p.vx;
    p.y += p.vy;

    const margin = 10;
    p.x = Math.max(margin, Math.min(GW - p.width - margin, p.x));
    p.y = Math.max(margin, Math.min(GH - p.height - margin, p.y));

    // v2.4.2: Auto-fire — fires ~5x/sec, rapid powerup doubles rate to ~10x/sec
    var fireRate = (g.activePowerups.rapid > 0) ? 6 : 12;
    p.shootTimer++;
    if (p.shootTimer >= fireRate) {
      firePlayerBullet(p.x + p.width, p.y + p.height / 2);
      if (typeof sfx !== 'undefined') sfx.shoot();
      p.shootTimer = 0;
    }

    // Special weapon (space) — v2.4.2: cooldown ~3sec (180 frames)
    p.specialTimer++;
    if (window.keys['Space'] && p.specialTimer >= 180) {
      fireSpecialWeapon();
      if (typeof sfx !== 'undefined') sfx.shootBig();
      p.specialTimer = 0;
    }

    // Tick powerups
    for (const key in g.activePowerups) {
      if (g.activePowerups[key] > 0) {
        g.activePowerups[key]--;
      }
    }

    // Shield tracking
    if (g.activePowerups.shield <= 0) {
      g.shieldHits = 0;
    }
  }

  function firePlayerBullet(x, y) {
    if (g.activePowerups.laser > 0) {
      // Laser beam
      g.playerBullets.push({
        x,
        y,
        vx: 6,
        vy: 0,
        width: 30,
        height: 3,
        damage: 2,
        type: 'laser',
      });
    } else if (g.activePowerups.spread > 0) {
      // 3-way spread
      for (let i = -1; i <= 1; i++) {
        g.playerBullets.push({
          x,
          y: y + i * 8,
          vx: 6,
          vy: i * 1.5,
          width: 8,
          height: 2,
          damage: 1,
          type: 'bullet',
        });
      }
    } else {
      // Normal bullet
      g.playerBullets.push({
        x,
        y,
        vx: 6,
        vy: 0,
        width: 8,
        height: 2,
        damage: 1,
        type: 'bullet',
      });
    }
  }

  function fireSpecialWeapon() {
    if (g.activePowerups.missile > 0) {
      // Homing missiles (up to 3)
      const targets = g.enemies.slice(0, 3);
      for (let i = 0; i < targets.length; i++) {
        g.playerBullets.push({
          x: g.player.x + g.player.width,
          y: g.player.y + g.player.height / 2 + i * 8 - 8,
          vx: 3,
          vy: 0,
          width: 6,
          height: 6,
          damage: 2,
          type: 'missile',
          target: targets[i],
          speed: 4,
        });
      }
    } else {
      // Default: multi-shot burst
      for (let i = -1; i <= 1; i++) {
        g.playerBullets.push({
          x: g.player.x + g.player.width,
          y: g.player.y + g.player.height / 2,
          vx: 5,
          vy: i * 3,
          width: 8,
          height: 2,
          damage: 1.5,
          type: 'bullet',
        });
      }
    }
  }

  // ============================================================================
  // ENEMIES
  // ============================================================================

  const enemyTypes = {
    scout: {
      width: 12,
      height: 10,
      hp: 1,
      speed: 2.5,
      points: 10,
      fireChance: 0.01,
      draw: drawEnemyScout,
    },
    cruiser: {
      width: 16,
      height: 12,
      hp: 2,
      speed: 1.5,
      points: 25,
      fireChance: 0.05,
      draw: drawEnemyCruiser,
    },
    bomber: {
      width: 20,
      height: 14,
      hp: 3,
      speed: 0.8,
      points: 40,
      fireChance: 0.03,
      draw: drawEnemyBomber,
    },
    elite: {
      width: 14,
      height: 12,
      hp: 2,
      speed: 3,
      points: 35,
      fireChance: 0.04,
      draw: drawEnemyElite,
    },
    boss: {
      width: 40,
      height: 30,
      hp: 20,
      speed: 0.5,
      points: 150,
      fireChance: 0.1,
      draw: drawEnemyBoss,
    },
  };

  function spawnEnemy(type, x, y) {
    const def = enemyTypes[type];
    return {
      type,
      x,
      y,
      vx: -def.speed * g.waveScrollSpeedMultiplier,
      vy: 0,
      width: def.width,
      height: def.height,
      hp: def.hp,
      maxHp: def.hp,
      shootTimer: Math.random() * 100,
      pattern: Math.random(),
      patternTimer: 0,
      angle: 0,
    };
  }

  function drawEnemyScout(enemy) {
    const ctx = g.ctx;
    ctx.fillStyle = '#ff6600';
    ctx.shadowColor = '#ff6600';
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.moveTo(enemy.x, enemy.y + 5);
    ctx.lineTo(enemy.x + 12, enemy.y);
    ctx.lineTo(enemy.x + 10, enemy.y + 5);
    ctx.lineTo(enemy.x + 12, enemy.y + 10);
    ctx.fill();
    ctx.shadowColor = 'transparent';
  }

  function drawEnemyCruiser(enemy) {
    const ctx = g.ctx;
    ctx.fillStyle = '#ff3300';
    ctx.shadowColor = '#ff3300';
    ctx.shadowBlur = 8;

    // Main body
    ctx.fillRect(enemy.x, enemy.y + 2, 16, 8);

    // Turret
    ctx.beginPath();
    ctx.arc(enemy.x + 12, enemy.y + 6, 3, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowColor = 'transparent';
  }

  function drawEnemyBomber(enemy) {
    const ctx = g.ctx;
    ctx.fillStyle = '#ff9900';
    ctx.shadowColor = '#ff9900';
    ctx.shadowBlur = 10;

    // Large body
    ctx.beginPath();
    ctx.ellipse(enemy.x + 10, enemy.y + 7, 10, 7, 0, 0, Math.PI * 2);
    ctx.fill();

    // Wings
    ctx.fillRect(enemy.x + 2, enemy.y + 5, 6, 4);
    ctx.fillRect(enemy.x + 16, enemy.y + 5, 6, 4);

    ctx.shadowColor = 'transparent';
  }

  function drawEnemyElite(enemy) {
    const ctx = g.ctx;
    ctx.fillStyle = '#ff00ff';
    ctx.shadowColor = '#ff00ff';
    ctx.shadowBlur = 10;

    // Diamond shape
    ctx.beginPath();
    ctx.moveTo(enemy.x + 7, enemy.y);
    ctx.lineTo(enemy.x + 14, enemy.y + 6);
    ctx.lineTo(enemy.x + 7, enemy.y + 12);
    ctx.lineTo(enemy.x, enemy.y + 6);
    ctx.fill();

    ctx.shadowColor = 'transparent';
  }

  function drawEnemyBoss(enemy) {
    const ctx = g.ctx;
    ctx.fillStyle = '#ffff00';
    ctx.shadowColor = '#ffff00';
    ctx.shadowBlur = 12;

    // Large complex shape
    ctx.beginPath();
    ctx.moveTo(enemy.x + 20, enemy.y + 5);
    ctx.lineTo(enemy.x + 30, enemy.y + 15);
    ctx.lineTo(enemy.x + 20, enemy.y + 25);
    ctx.lineTo(enemy.x + 10, enemy.y + 25);
    ctx.lineTo(enemy.x, enemy.y + 15);
    ctx.lineTo(enemy.x + 10, enemy.y + 5);
    ctx.fill();

    // HP bar
    const hpPercent = enemy.hp / enemy.maxHp;
    ctx.strokeStyle = '#ffff00';
    ctx.lineWidth = 1;
    ctx.strokeRect(enemy.x, enemy.y - 5, 40, 3);
    ctx.fillStyle = '#ffff00';
    ctx.fillRect(enemy.x, enemy.y - 5, 40 * hpPercent, 3);

    ctx.shadowColor = 'transparent';
  }

  function updateEnemies() {
    for (let i = g.enemies.length - 1; i >= 0; i--) {
      const e = g.enemies[i];

      // Movement patterns
      e.patternTimer++;
      if (e.type === 'scout') {
        e.vy = Math.sin(e.patternTimer * 0.05) * 2;
      } else if (e.type === 'elite') {
        // Homing: move toward player
        const dx = g.player.x - e.x;
        const dy = g.player.y - e.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 0) {
          e.vx = -(Math.cos(Math.atan2(dy, dx)) * 2.5);
          e.vy = Math.sin(Math.atan2(dy, dx)) * 2.5;
        }
      }

      e.x += e.vx;
      e.y += e.vy;

      // Firing
      e.shootTimer++;
      const fireInterval = 1 / enemyTypes[e.type].fireChance;
      if (e.shootTimer > fireInterval) {
        fireEnemyBullet(e);
        e.shootTimer = 0;
      }

      // Off-screen removal
      if (e.x + e.width < -10 || e.x > GW + 10) {
        g.enemies.splice(i, 1);
      }
    }
  }

  function fireEnemyBullet(enemy) {
    const vx = -3 - Math.random() * 2;
    const vy = (Math.random() - 0.5) * 3;
    g.enemyBullets.push({
      x: enemy.x,
      y: enemy.y + enemy.height / 2,
      vx,
      vy,
      width: 6,
      height: 2,
      damage: 1,
    });
  }

  function drawEnemy(enemy) {
    const def = enemyTypes[enemy.type];
    def.draw(enemy);
  }

  // ============================================================================
  // ASTEROIDS
  // ============================================================================

  function spawnAsteroid() {
    const size = Math.random() * 2 + 1; // 1-3
    const hp = Math.floor(size);
    return {
      x: GW + 20,
      y: Math.random() * GH,
      vx: -2 - Math.random() * 2,
      vy: (Math.random() - 0.5) * 3,
      radius: 6 + size * 4,
      hp,
      maxHp: hp,
      rotation: Math.random() * Math.PI * 2,
      rotationSpeed: (Math.random() - 0.5) * 0.1,
      points: 5 + hp * 5,
    };
  }

  function drawAsteroid(ast) {
    const ctx = g.ctx;
    ctx.save();
    ctx.translate(ast.x, ast.y);
    ctx.rotate(ast.rotation);

    ctx.fillStyle = '#996633';
    ctx.shadowColor = '#996633';
    ctx.shadowBlur = 4;

    // Irregular polygon
    ctx.beginPath();
    const sides = 8;
    for (let i = 0; i < sides; i++) {
      const angle = (Math.PI * 2 * i) / sides;
      const r = ast.radius + (Math.sin(angle * 3) * ast.radius * 0.4);
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.restore();
  }

  function updateAsteroids() {
    for (let i = g.asteroids.length - 1; i >= 0; i--) {
      const ast = g.asteroids[i];
      ast.x += ast.vx;
      ast.y += ast.vy;
      ast.rotation += ast.rotationSpeed;

      if (ast.x + ast.radius < -10 || ast.x - ast.radius > GW + 10) {
        g.asteroids.splice(i, 1);
      }
    }
  }

  // ============================================================================
  // POWERUPS
  // ============================================================================

  const powerupTypes = {
    rapid: { color: '#ffff00', char: 'R' },
    spread: { color: '#00ff00', char: 'S' },
    laser: { color: '#ff00ff', char: 'L' },
    shield: { color: '#00ffff', char: 'H' },
    heal: { color: '#ff6600', char: '+' },
    magnet: { color: '#ff0099', char: 'M' },
    missile: { color: '#ffaa00', char: 'X' },
  };

  function spawnPowerup(x, y, type) {
    if (!type) {
      const types = Object.keys(powerupTypes);
      type = types[Math.floor(Math.random() * types.length)];
    }
    g.powerups.push({
      x,
      y,
      vx: -1.5,
      vy: (Math.random() - 0.5) * 1,
      width: 10,
      height: 10,
      type,
      rotation: 0,
      pulse: 0,
    });
  }

  function drawPowerup(pow) {
    const ctx = g.ctx;
    const def = powerupTypes[pow.type];
    const pulse = Math.sin(pow.pulse * 0.1) * 0.5 + 1.5;

    ctx.fillStyle = def.color;
    ctx.shadowColor = def.color;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(pow.x, pow.y, 5 + pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 8px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(def.char, pow.x, pow.y);

    ctx.shadowColor = 'transparent';
  }

  function updatePowerups() {
    const magnetRadius = 100;
    for (let i = g.powerups.length - 1; i >= 0; i--) {
      const pow = g.powerups[i];
      pow.x += pow.vx;
      pow.y += pow.vy;
      pow.pulse++;

      // Magnet effect
      if (g.activePowerups.magnet > 0) {
        const dx = g.player.x - pow.x;
        const dy = g.player.y - pow.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < magnetRadius) {
          const speed = 5;
          pow.vx += (dx / dist) * speed;
          pow.vy += (dy / dist) * speed;
        }
      }

      if (pow.x + 10 < -10 || pow.x - 10 > GW + 10) {
        g.powerups.splice(i, 1);
      }
    }
  }

  // ============================================================================
  // COLLISION & DAMAGE
  // ============================================================================

  function checkCollisions() {
    // Player bullets vs enemies
    for (let i = g.playerBullets.length - 1; i >= 0; i--) {
      const bullet = g.playerBullets[i];

      for (let j = g.enemies.length - 1; j >= 0; j--) {
        const enemy = g.enemies[j];

        if (
          bullet.x < enemy.x + enemy.width &&
          bullet.x + bullet.width > enemy.x &&
          bullet.y < enemy.y + enemy.height &&
          bullet.y + bullet.height > enemy.y
        ) {
          enemy.hp -= bullet.damage;
          if (typeof sfx !== 'undefined') sfx.hit();
          if (bullet.type !== 'laser') {
            g.playerBullets.splice(i, 1);
          }

          if (enemy.hp <= 0) {
            if (typeof sfx !== 'undefined') { enemy.type === 'boss' ? sfx.explode() : sfx.kill(); }
            addScore(enemyTypes[enemy.type].points);
            burstParticles(enemy.x + enemy.width / 2, enemy.y + enemy.height / 2, 10, '#ff6600', 2);
            g.enemies.splice(j, 1);
            g.waveKilledInWave++;

            // Powerup drop
            if (Math.random() < 0.3) {
              spawnPowerup(enemy.x, enemy.y);
            }

            g.lastKillTime = Date.now();
            updateCombo();
          }

          break;
        }
      }
    }

    // Player bullets vs asteroids
    for (let i = g.playerBullets.length - 1; i >= 0; i--) {
      const bullet = g.playerBullets[i];

      for (let j = g.asteroids.length - 1; j >= 0; j--) {
        const ast = g.asteroids[j];
        const dx = bullet.x - ast.x;
        const dy = bullet.y - ast.y;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist < ast.radius + 4) {
          ast.hp -= bullet.damage;
          if (bullet.type !== 'laser') {
            g.playerBullets.splice(i, 1);
          }

          if (ast.hp <= 0) {
            if (typeof sfx !== 'undefined') sfx.explode();
            addScore(ast.points);
            burstParticles(ast.x, ast.y, 8, '#996633', 2);
            g.asteroids.splice(j, 1);

            if (Math.random() < 0.4) {
              spawnPowerup(ast.x, ast.y);
            }
          }

          break;
        }
      }
    }

    // Enemy bullets vs player
    for (let i = g.enemyBullets.length - 1; i >= 0; i--) {
      const bullet = g.enemyBullets[i];

      if (
        bullet.x < g.player.x + g.player.width &&
        bullet.x + bullet.width > g.player.x &&
        bullet.y < g.player.y + g.player.height &&
        bullet.y + bullet.height > g.player.y
      ) {
        g.enemyBullets.splice(i, 1);

        if (g.activePowerups.shield > 0) {
          g.shieldHits++;
          if (g.shieldHits >= 3) {
            g.activePowerups.shield = 0;
            g.shieldHits = 0;
          }
          if (typeof sfx !== 'undefined') sfx.hit();
          burstParticles(g.player.x, g.player.y, 6, '#00ffff', 2);
        } else {
          g.player.hp--;
          if (typeof sfx !== 'undefined') sfx.playerHit();
          burstParticles(g.player.x, g.player.y, 8, '#ff0000', 2);
          g.screenShake = 10;
          g.screenShakeIntensity = 2;

          if (g.player.hp <= 0) {
            endGame(g, 'player_dead');
          }
        }
      }
    }

    // Powerup collection
    for (let i = g.powerups.length - 1; i >= 0; i--) {
      const pow = g.powerups[i];

      if (
        pow.x < g.player.x + g.player.width &&
        pow.x + pow.width > g.player.x &&
        pow.y < g.player.y + g.player.height &&
        pow.y + pow.height > g.player.y
      ) {
        g.powerups.splice(i, 1);
        if (typeof sfx !== 'undefined') sfx.powerup();

        if (pow.type === 'heal') {
          g.player.hp = Math.min(g.player.maxHp, g.player.hp + 1);
        } else if (pow.type === 'shield') {
          g.activePowerups.shield = 300;
          g.shieldHits = 0;
        } else {
          const duration =
            pow.type === 'laser'
              ? 300
              : pow.type === 'magnet'
                ? 600
                : 480;
          g.activePowerups[pow.type] = duration;
        }

        burstParticles(pow.x, pow.y, 8, powerupTypes[pow.type].color, 2);
      }
    }
  }

  // ============================================================================
  // WAVE MANAGEMENT
  // ============================================================================

  function updateWaveLogic() {
    if (g.isBossWave) {
      if (g.enemies.length === 0) {
        // Boss defeated
        g.isBossWave = false;
        g.wave++;
        g.waveKilledInWave = 0;
        if (typeof sfx !== 'undefined') sfx.waveUp();
        startWave();
      }
    } else {
      if (g.waveKilledInWave >= g.enemiesPerWave) {
        g.wave++;
        g.waveKilledInWave = 0;
        if (typeof sfx !== 'undefined') sfx.waveUp();
        startWave();
      }
    }
  }

  function startWave() {
    g.waveProgress = 0;
    g.spawnTimer = 0;
    g.spawnInterval = Math.max(40, 90 - g.wave * 5);
    g.waveScrollSpeedMultiplier = 1 + g.wave * 0.1;

    // Boss every 5 waves
    if (g.wave % 5 === 0) {
      g.isBossWave = true;
      g.enemiesPerWave = 1;
      g.bossPhase = 0;
    } else {
      g.isBossWave = false;
      g.enemiesPerWave = 3 + Math.floor(g.wave / 2);
    }
  }

  function updateSpawning() {
    g.spawnTimer++;

    if (g.spawnTimer > g.spawnInterval) {
      g.spawnTimer = 0;

      if (g.isBossWave && g.enemies.length === 0) {
        g.enemies.push(spawnEnemy('boss', GW, GH / 2));
      } else if (!g.isBossWave) {
        // Determine enemy type based on wave
        let types = ['scout'];
        if (g.wave >= 3) types.push('cruiser');
        if (g.wave >= 6) types.push('bomber');
        if (g.wave >= 9) types.push('elite');

        const type = types[Math.floor(Math.random() * types.length)];
        const y = Math.random() * (GH - 30) + 15;
        g.enemies.push(spawnEnemy(type, GW, y));
      }
    }

    // Asteroid spawning
    g.asteroidSpawnTimer++;
    if (g.asteroidSpawnTimer > g.asteroidSpawnInterval) {
      g.asteroidSpawnTimer = 0;
      g.asteroids.push(spawnAsteroid());
    }
  }

  // ============================================================================
  // SCORING & COMBO
  // ============================================================================

  function addScore(points) {
    const multiplier = Math.max(1, Math.floor(g.combo / 2) + 1);
    const adjusted = Math.floor(points * multiplier);
    g.score += adjusted;

    if (g.score >= SCORE_GOAL && !g.goalMet) {
      g.goalMet = true;
      if (typeof sfx !== 'undefined') sfx.goalMet();
      // Show skip bar — same as game1
      var sb = document.getElementById('skipBar');
      if (sb) {
        sb.classList.remove('hidden');
        var lbl = document.getElementById('skipLabel');
        if (lbl && typeof calcSessionLabel === 'function') {
          lbl.textContent = '● ' + calcSessionLabel(g.score).toUpperCase() + ' EARNED — KEEP PLAYING OR SKIP';
        }
      }
    }
  }

  function updateCombo() {
    g.combo++;
    g.comboTimer = 120; // 2 seconds
  }

  // ============================================================================
  // BACKGROUND & EFFECTS
  // ============================================================================

  function drawBackground() {
    const ctx = g.ctx;

    // Background color based on wave
    const waveProgression = Math.min(g.wave / 20, 1);
    const r = Math.floor(10 + waveProgression * 100);
    const gr = Math.floor(5 + waveProgression * 50);
    const b = Math.floor(30 + (1 - waveProgression) * 30);
    ctx.fillStyle = `rgb(${r}, ${gr}, ${b})`;
    ctx.fillRect(0, 0, GW, GH);

    // Parallax stars
    ctx.fillStyle = '#ffffff';
    const scrollX1 = (g.scrollX * 0.2) % 100;
    const scrollX2 = (g.scrollX * 0.5) % 200;
    const scrollX3 = (g.scrollX * 1) % 300;

    // Far stars
    for (let i = 0; i < 20; i++) {
      const x = (i * 100 - scrollX1) % GW;
      const y = (i * 50) % GH;
      ctx.fillRect(x, y, 1, 1);
    }

    // Mid stars
    ctx.fillStyle = '#cccccc';
    for (let i = 0; i < 15; i++) {
      const x = (i * 120 - scrollX2) % GW;
      const y = (i * 70) % GH;
      ctx.fillRect(x, y, 1.5, 1.5);
    }

    // Near stars
    ctx.fillStyle = '#aaaaaa';
    for (let i = 0; i < 10; i++) {
      const x = (i * 150 - scrollX3) % GW;
      const y = (i * 90) % GH;
      ctx.fillRect(x, y, 2, 2);
    }
  }

  function drawHUD() {
    const ctx = g.ctx;

    // Progress bar at bottom
    const barY = GH - 8;
    const barWidth = GW;
    ctx.fillStyle = '#444444';
    ctx.fillRect(0, barY, barWidth, 8);

    const progress = Math.min(g.score / SCORE_GOAL, 1);
    ctx.fillStyle = '#00ff00';
    ctx.fillRect(0, barY, barWidth * progress, 8);

    ctx.strokeStyle = '#00ff00';
    ctx.lineWidth = 1;
    ctx.strokeRect(0, barY, barWidth, 8);
  }

  function updateComboTimer() {
    if (g.comboTimer > 0) {
      g.comboTimer--;
    } else {
      g.combo = 0;
    }
  }

  // ============================================================================
  // PUBLIC API
  // ============================================================================

  window.createGame2 = function() {
    g.canvas = document.getElementById('gameCanvas');
    g.ctx = g.canvas.getContext('2d');
    g.score = 0;
    g.combo = 0;
    g.wave = 1;
    g.waveKilledInWave = 0;
    g.player.hp = 3;
    g.player.x = 60;
    g.player.y = GH / 2 - 7;
    g.player.shootTimer = 0;
    g.player.specialTimer = 0;
    g.enemies = [];
    g.asteroids = [];
    g.playerBullets = [];
    g.enemyBullets = [];
    g.powerups = [];
    g.particles = [];
    g.activePowerups = {
      rapid: 0,
      spread: 0,
      laser: 0,
      missile: 0,
      magnet: 0,
      shield: 0,
    };
    g.shieldHits = 0;
    g.scrollX = 0;
    g.goalMet = false;
    g.screenShake = 0;
    g.isBossWave = false;
    startWave();
    return g;
  };

  window.update2 = function(gameState, now, dt) {
    g = gameState;
    updatePlayer();
    updateEnemies();
    updateAsteroids();
    updatePowerups();
    updateSpawning();
    updateWaveLogic();
    checkCollisions();
    updateComboTimer();

    // Update bullets
    g.playerBullets = g.playerBullets.filter((b) => {
      b.x += b.vx;
      b.y += b.vy;

      // Homing missiles
      if (b.type === 'missile' && b.target) {
        const dx = b.target.x - b.x;
        const dy = b.target.y - b.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 0) {
          b.vx = (dx / dist) * b.speed * 0.8 + b.vx * 0.2;
          b.vy = (dy / dist) * b.speed * 0.8 + b.vy * 0.2;
        }
      }

      return b.x > -10 && b.x < GW + 10 && b.y > -10 && b.y < GH + 10;
    });

    g.enemyBullets = g.enemyBullets.filter((b) => {
      b.x += b.vx;
      b.y += b.vy;
      return b.x > -10 && b.x < GW + 10 && b.y > -10 && b.y < GH + 10;
    });

    // Particles
    g.particles = g.particles.filter((p) => {
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= 0.96;
      p.vy *= 0.96;
      p.life--;
      return p.life > 0;
    });

    // Scroll
    g.scrollX += g.scrollSpeed * g.waveScrollSpeedMultiplier;

    // Screen shake
    if (g.screenShake > 0) {
      g.screenShake--;
    }
  };

  window.draw2 = function(gameState, now) {
    g = gameState;
    const ctx = g.ctx;

    // Screen shake offset
    const shakeX = g.screenShake > 0 ? (Math.random() - 0.5) * g.screenShakeIntensity : 0;
    const shakeY = g.screenShake > 0 ? (Math.random() - 0.5) * g.screenShakeIntensity : 0;

    ctx.save();
    ctx.translate(shakeX, shakeY);

    drawBackground();

    // Enemies
    g.enemies.forEach(drawEnemy);

    // Asteroids
    g.asteroids.forEach(drawAsteroid);

    // Powerups
    g.powerups.forEach(drawPowerup);

    // Player bullets
    g.playerBullets.forEach((b) => {
      if (b.type === 'laser') {
        ctx.strokeStyle = '#00ffff';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x + b.width, b.y);
        ctx.stroke();
      } else if (b.type === 'missile') {
        ctx.fillStyle = '#ffaa00';
        ctx.shadowColor = '#ffaa00';
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.arc(b.x, b.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowColor = 'transparent';
      } else {
        ctx.fillStyle = '#00ffff';
        ctx.shadowColor = '#00ffff';
        ctx.shadowBlur = 4;
        ctx.fillRect(b.x, b.y, b.width, b.height);
        ctx.shadowColor = 'transparent';
      }
    });

    // Enemy bullets
    g.enemyBullets.forEach((b) => {
      ctx.fillStyle = '#ff6600';
      ctx.shadowColor = '#ff6600';
      ctx.shadowBlur = 4;
      ctx.fillRect(b.x, b.y, b.width, b.height);
      ctx.shadowColor = 'transparent';
    });

    // Particles
    g.particles.forEach((p) => {
      ctx.fillStyle = p.color;
      ctx.globalAlpha = p.life / p.maxLife;
      ctx.fillRect(p.x, p.y, 2, 2);
      ctx.globalAlpha = 1;
    });

    // Player
    drawPlayerShip(g.player.x, g.player.y);

    // Shield indicator
    if (g.activePowerups.shield > 0) {
      ctx.strokeStyle = '#00ffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(g.player.x + g.player.width / 2, g.player.y + g.player.height / 2, 25, 0, Math.PI * 2);
      ctx.stroke();
    }

    // HUD
    drawHUD();

    ctx.restore();
  };

  window.updateHUD2 = function() {
    document.getElementById('hudScore').textContent = 'SCORE: ' + String(g.score).padStart(6, '0');
    document.getElementById('hudGoal').textContent  = g.goalMet ? 'GOAL: \u2713 MET!' : 'GOAL: ' + String(SCORE_GOAL).padStart(6, '0');
    document.getElementById('hudWave').textContent  = 'WAVE ' + g.wave;
    var hp = g.player;
    document.getElementById('hudHp').textContent = Array.from({length: hp.maxHp}, function(_, i) { return i < hp.hp ? '\u2665' : '\u2661'; }).join(' ');
  };

  // ── Gate-compatible startGame2 / loop2 ──────────────────────
  // Called by gate.html when player picks "Neon Drift"
  window.startGame2 = function() {
    // SPRINT-28 FIX: kill any existing loop before starting a new game
    if (_raf2) { cancelAnimationFrame(_raf2); _raf2 = null; }
    ['ovGameOver','ovUnlock','ovSession','skipBar'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.classList.add('hidden');
    });
    window.createGame2();
    g.active = true;
    g.state  = 'playing';
    g.startTime = performance.now();
    g.lastFrameTime = 0;
    if (typeof sfx !== 'undefined') sfx.startAmbient();
    if (typeof bvTrack === 'function') bvTrack({ event: 'game_start', game: 'neon_drift' });
    _raf2 = requestAnimationFrame(window.loop2); // SPRINT-28 FIX: store id
  };

  window.loop2 = function(now) {
    if (!g || !g.active) return;
    var dt = now - (g.lastFrameTime || now);
    g.lastFrameTime = now;

    if (g.state === 'playing') {
      window.update2(g, now, dt);
      window.draw2(g, now);
      window.updateHUD2();
    } else if (g.state === 'gameover') {
      window.draw2(g, now);
      window.updateHUD2();
      if (typeof bvTrack === 'function') bvTrack({ event: 'game_complete', game: 'neon_drift', score: g.score, goalMet: g.goalMet });
      if (g.goalMet) {
        showGoalMet(g);
      } else {
        showGameOver(g);
      }
      g.state = 'done';
    }
    // SPRINT-28 FIX: only keep looping if game is still alive
    if (g && g.state !== 'done') { _raf2 = requestAnimationFrame(window.loop2); }
  };

  // Called by collision logic when player dies
  window.endGame2 = function() {
    g.state = 'gameover';
  };

  // v2.4.2: endGame is now defined at the top of the IIFE scope — no override needed
})();
