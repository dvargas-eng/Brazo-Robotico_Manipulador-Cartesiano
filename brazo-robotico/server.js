const express = require('express');
const mqtt = require('mqtt');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const mysql = require('mysql2/promise');

const app = express();
const port = 3000;

// Variable para estado de conexión
let esp32Connected = false;
let serialPort = null;
let currentDibujoId = null; // ID del dibujo actual en progreso

// ========== CONFIGURACIÓN MySQL ==========
const dbConfig = {
    host: 'localhost',
    user: 'root',        // ⚠️ CAMBIA ESTO
    password: 'Danielytatan1',  // ⚠️ CAMBIA ESTO
    database: 'brazo_robotico',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
};

let pool;

// Crear pool de conexiones
async function initDatabase() {
    try {
        pool = mysql.createPool(dbConfig);
        // Probar conexión
        const connection = await pool.getConnection();
        console.log('✅ Conectado a MySQL');
        connection.release();
    } catch (error) {
        console.error('❌ Error conectando a MySQL:', error.message);
        process.exit(1);
    }
}

// ========== FUNCIONES DE BASE DE DATOS ==========

// Insertar nuevo dibujo al iniciar
async function insertarNuevoDibujo(coordenadas, numeroPuntos) {
    try {
        const [result] = await pool.execute(
            `INSERT INTO dibujos 
            (fecha_hora_inicio, coordenadas_totales, numero_puntos, estado) 
            VALUES (NOW(), ?, ?, 'en_progreso')`,
            [JSON.stringify(coordenadas), numeroPuntos]
        );
        
        currentDibujoId = result.insertId;
        console.log(`✅ Dibujo #${currentDibujoId} guardado en BD`);
        return currentDibujoId;
    } catch (error) {
        console.error('❌ Error insertando dibujo:', error.message);
        return null;
    }
}

// Actualizar porcentaje de progreso
async function actualizarPorcentaje(dibujoId, porcentaje) {
    try {
        await pool.execute(
            `UPDATE dibujos SET porcentaje_dibujo = ? WHERE numero_dibujo = ?`,
            [porcentaje, dibujoId]
        );
        console.log(`📊 Dibujo #${dibujoId} - Progreso: ${porcentaje}%`);
    } catch (error) {
        console.error('❌ Error actualizando porcentaje:', error.message);
    }
}

// Finalizar dibujo
async function finalizarDibujo(dibujoId, estado = 'completado') {
    try {
        await pool.execute(
            `UPDATE dibujos 
            SET fecha_hora_finalizacion = NOW(), 
                porcentaje_dibujo = 100.00,
                estado = ?
            WHERE numero_dibujo = ?`,
            [estado, dibujoId]
        );
        console.log(`✅ Dibujo #${dibujoId} finalizado con estado: ${estado}`);
        currentDibujoId = null;
    } catch (error) {
        console.error('❌ Error finalizando dibujo:', error.message);
    }
}

// Marcar dibujo como error
async function marcarError(dibujoId) {
    await finalizarDibujo(dibujoId, 'error');
}

// ========== CONFIGURACIÓN MQTT ==========
const mqttClient = mqtt.connect('mqtt://broker.hivemq.com');

mqttClient.on('connect', () => {
    console.log('✅ Conectado al broker MQTT');
});

mqttClient.on('error', (err) => {
    console.error('❌ Error MQTT:', err.message);
});

// ========== CONEXIÓN ESP32 ==========
function connectESP32() {
    SerialPort.list().then(ports => {
        console.log('🔍 Puertos COM disponibles:');
        ports.forEach(p => {
            console.log(`   - ${p.path}`);
        });
        
        const esp32Port = ports.find(p => 
            p.path.includes('COM') || 
            p.manufacturer?.includes('Silicon Labs') ||
            p.manufacturer?.includes('FTDI') ||
            p.manufacturer?.includes('CH340') ||
            p.manufacturer?.includes('USB')
        );
        
        if (esp32Port) {
            console.log(`📡 Intentando conectar con ESP32 en ${esp32Port.path}...`);
            
            serialPort = new SerialPort({
                path: esp32Port.path,
                baudRate: 115200
            });
            
            const parser = serialPort.pipe(new ReadlineParser({ delimiter: '\n' }));
            
            serialPort.on('open', () => {
                esp32Connected = true;
                console.log('✅ ESP32 Conectado correctamente');
            });
            
            serialPort.on('error', (err) => {
                esp32Connected = false;
                console.error('❌ Error en puerto serial:', err.message);
            });
            
            serialPort.on('close', () => {
                esp32Connected = false;
                console.log('⚠️  Conexión con ESP32 cerrada');
                serialPort = null;
                setTimeout(connectESP32, 5000);
            });
            
            // ========== ESCUCHAR MENSAJES DEL ESP32 ==========
            parser.on('data', async (data) => {
                const mensaje = data.trim();
                console.log('📩 ESP32:', mensaje);
                
                // Detectar progreso del dibujo
                if (mensaje.includes('Progreso:') && currentDibujoId) {
                    // Formato esperado: "⏳ Progreso: 20/100 puntos (20.0%)"
                    const match = mensaje.match(/(\d+\.\d+)%/);
                    if (match) {
                        const porcentaje = parseFloat(match[1]);
                        await actualizarPorcentaje(currentDibujoId, porcentaje);
                    }
                }
                
                // Detectar finalización (cuando levanta la pluma)
                if (mensaje.includes('Levantando pluma') && currentDibujoId) {
                    setTimeout(async () => {
                        await finalizarDibujo(currentDibujoId, 'completado');
                    }, 500);
                }
                
                // Detectar completado exitoso
                if (mensaje.includes('COMPLETADO') && currentDibujoId) {
                    await finalizarDibujo(currentDibujoId, 'completado');
                }
                
                // Detectar errores
                if (mensaje.includes('Error') && currentDibujoId) {
                    await marcarError(currentDibujoId);
                }
            });
        } else {
            console.log('⚠️  ESP32 no encontrado. Reintentando en 5 segundos...');
            setTimeout(connectESP32, 5000);
        }
    }).catch(err => {
        console.error('❌ Error listando puertos:', err);
        setTimeout(connectESP32, 5000);
    });
}

// ========== MIDDLEWARE ==========
app.use(express.static('public'));
app.use(express.json());

// ========== ENDPOINTS API ==========

// Verificar estado de conexión
app.get('/api/status', (req, res) => {
    res.json({ 
        connected: esp32Connected,
        port: serialPort?.path || 'No conectado',
        dibujoEnProgreso: currentDibujoId !== null,
        dibujoId: currentDibujoId
    });
});

// Enviar comando al ESP32 y guardar en BD
app.post('/api/comando', async (req, res) => {
    if (!esp32Connected || !serialPort) {
        return res.status(503).json({ 
            success: false, 
            mensaje: 'ESP32 no conectado' 
        });
    }
    
    const comando = req.body;
    console.log('🤖 Comando recibido:', comando);
    
    // ========== GUARDAR EN BASE DE DATOS ==========
    if (comando.modo === 'manual' && comando.path) {
        const coordenadas = comando.path.map(p => ({ x: p[0], y: p[1] }));
        const numeroPuntos = comando.path.length;
        
        // Insertar en BD antes de enviar al ESP32
        await insertarNuevoDibujo(coordenadas, numeroPuntos);
    }
    
    // Enviar por Serial al ESP32
    serialPort.write(JSON.stringify(comando) + '\n', (err) => {
        if (err) {
            console.error('❌ Error enviando comando:', err);
            if (currentDibujoId) {
                marcarError(currentDibujoId);
            }
            return res.status(500).json({ 
                success: false, 
                mensaje: 'Error al enviar comando' 
            });
        }
        
        res.json({ 
            success: true, 
            mensaje: 'Comando enviado al brazo',
            dibujoId: currentDibujoId
        });
    });
});

// Listar puertos disponibles
app.get('/api/ports', async (req, res) => {
    try {
        const ports = await SerialPort.list();
        res.json({ 
            ports: ports.map(p => ({
                path: p.path,
                manufacturer: p.manufacturer,
                serialNumber: p.serialNumber
            }))
        });
    } catch (err) {
        res.status(500).json({ 
            error: 'Error listando puertos',
            mensaje: err.message 
        });
    }
});

// ========== NUEVOS ENDPOINTS PARA CONSULTAS BD ==========

// Obtener todos los dibujos
app.get('/api/dibujos', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM dibujos ORDER BY numero_dibujo DESC LIMIT 50'
        );
        res.json({ success: true, dibujos: rows });
    } catch (error) {
        res.status(500).json({ 
            success: false, 
            mensaje: error.message 
        });
    }
});

// Obtener un dibujo específico
app.get('/api/dibujos/:id', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM dibujos WHERE numero_dibujo = ?',
            [req.params.id]
        );
        if (rows.length > 0) {
            res.json({ success: true, dibujo: rows[0] });
        } else {
            res.status(404).json({ 
                success: false, 
                mensaje: 'Dibujo no encontrado' 
            });
        }
    } catch (error) {
        res.status(500).json({ 
            success: false, 
            mensaje: error.message 
        });
    }
});

// Estadísticas generales
app.get('/api/estadisticas', async (req, res) => {
    try {
        const [stats] = await pool.execute(`
            SELECT 
                COUNT(*) as total_dibujos,
                SUM(CASE WHEN estado = 'completado' THEN 1 ELSE 0 END) as completados,
                SUM(CASE WHEN estado = 'error' THEN 1 ELSE 0 END) as errores,
                AVG(numero_puntos) as promedio_puntos,
                MAX(numero_puntos) as max_puntos
            FROM dibujos
        `);
        res.json({ success: true, estadisticas: stats[0] });
    } catch (error) {
        res.status(500).json({ 
            success: false, 
            mensaje: error.message 
        });
    }
});

// ========== MANEJO DE CIERRE GRACEFUL ==========
process.on('SIGINT', async () => {
    console.log('\n⚠️  Cerrando servidor...');
    if (serialPort && serialPort.isOpen) {
        serialPort.close();
    }
    if (mqttClient) {
        mqttClient.end();
    }
    if (pool) {
        await pool.end();
        console.log('✅ Conexión MySQL cerrada');
    }
    process.exit(0);
});

// ========== INICIAR SERVIDOR ==========
app.listen(port, async () => {
    console.log(`🚀 Servidor corriendo en http://localhost:${port}`);
    console.log('📂 Abre tu navegador y ve a esa dirección');
    console.log('-------------------------------------------');
    
    // Inicializar BD
    await initDatabase();
    
    // Intentar conectar con ESP32
    connectESP32();
});