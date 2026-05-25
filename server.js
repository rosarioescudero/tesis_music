const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { v2: cloudinary } = require('cloudinary');
const { Readable } = require('stream');

// Configuración de Cloudinary
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const archivoDatos = path.join(__dirname, 'pacientes.json');
const analysisOutputsDir = path.join(__dirname, 'analysis_outputs');

if (!fs.existsSync(analysisOutputsDir)) {
    fs.mkdirSync(analysisOutputsDir, { recursive: true });
}

app.use(cors());
app.use(express.json());
app.use('/audios', express.static(path.join(__dirname, 'audios')));
app.use('/analysis_outputs', express.static(analysisOutputsDir));

function leerPacientes() {
    if (!fs.existsSync(archivoDatos)) {
        return [];
    }
    return JSON.parse(fs.readFileSync(archivoDatos, 'utf-8'));
}

function guardarPacientes(pacientes) {
    fs.writeFileSync(archivoDatos, JSON.stringify(pacientes, null, 2));
}

function normalizarTexto(valor) {
    return String(valor || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\\/g, '/')
        .toLowerCase();
}

function obtenerRutaAudioPaciente(index, pista) {
    const pacientes = leerPacientes();
    const paciente = pacientes[Number(index)];
    if (!paciente || !Array.isArray(paciente.evaluaciones_detalladas)) return null;

    const evaluacion = paciente.evaluaciones_detalladas.find(
        ev => String(ev.nro_pista) === String(pista)
    );
    if (!evaluacion || !evaluacion.archivo) return null;

    const audiosBase = path.join(__dirname, 'audios');
    const archivoOriginal = String(evaluacion.archivo);
    const rutaDirecta = path.join(audiosBase, ...archivoOriginal.split('/'));
    if (fs.existsSync(rutaDirecta)) return rutaDirecta;

    const normalizadoObjetivo = normalizarTexto(archivoOriginal);
    const archivosDisponibles = fs.readdirSync(audiosBase, { recursive: true, withFileTypes: true });

    for (const entrada of archivosDisponibles) {
        if (!entrada.isFile()) continue;
        const relativa = path.relative(audiosBase, path.join(entrada.parentPath, entrada.name));
        if (normalizarTexto(relativa) === normalizadoObjetivo) {
            return path.join(entrada.parentPath, entrada.name);
        }
    }

    const basenameObjetivo = normalizarTexto(path.basename(archivoOriginal));
    for (const entrada of archivosDisponibles) {
        if (!entrada.isFile()) continue;
        if (normalizarTexto(entrada.name) === basenameObjetivo) {
            return path.join(entrada.parentPath, entrada.name);
        }
    }

    return null;
}

// Multer en memoria (no guarda en disco, sube directo a Cloudinary)
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: function (req, file, cb) {
        if (/video\//.test(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Solo se permiten archivos de video.'));
        }
    }
});

// Función para subir buffer a Cloudinary
function subirACloudinary(buffer, publicId) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            {
                resource_type: 'video',
                public_id: publicId,
                overwrite: true,
                folder: 'tesis-music'
            },
            (error, result) => {
                if (error) reject(error);
                else resolve(result);
            }
        );
        Readable.from(buffer).pipe(stream);
    });
}

// ==========================================
// RUTAS DE PACIENTES
// ==========================================

app.get('/api/pacientes', (req, res) => {
    const pacientes = leerPacientes();
    res.json(pacientes.map(p => ({ ...p, videos: p.videos || {} })));
});

app.post('/api/pacientes', (req, res) => {
    const pacientes = leerPacientes();
    pacientes.push(req.body);
    guardarPacientes(pacientes);
    res.status(201).json({ mensaje: 'Paciente guardado con éxito' });
});

app.patch('/api/pacientes/:index', (req, res) => {
    const pacientes = leerPacientes();
    const index = Number(req.params.index);

    if (!Number.isInteger(index) || index < 0 || index >= pacientes.length) {
        return res.status(404).json({ error: 'Paciente no encontrado.' });
    }

    const actual = pacientes[index] || {};
    const payload = req.body || {};

    pacientes[index] = {
        ...actual,
        ...payload,
        bnpm: {
            ...(actual.bnpm || {}),
            ...(payload.bnpm || {})
        }
    };

    guardarPacientes(pacientes);
    res.json({ mensaje: 'Paciente actualizado con éxito.', paciente: pacientes[index] });
});

// ==========================================
// RUTAS DE VIDEOS (ahora con Cloudinary)
// ==========================================

// Subir video → va a Cloudinary, guarda la URL en pacientes.json
app.post('/api/pacientes/:index/videos/:pista', upload.single('video'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No se recibió ningún archivo de video.' });
    }

    try {
        const { index, pista } = req.params;
                // Preservar el nombre original del archivo (sin extensión para Cloudinary)
        // Nombre limpio SOLO para Cloudinary (sin caracteres inválidos)
        const nombreParaCloudinary = req.file.originalname
            .replace(/\s+/g, '_')
            .replace(/\.[^/.]+$/, '')
            .replace(/[%+<>:"/\\|?*]/g, '-');
        const publicId = `p${index}_pi${pista}_${nombreParaCloudinary}`;
        
        // Nombre original completo para mandarlo al backend Python
        const nombreOriginalCompleto = req.file.originalname.replace(/\s+/g, '_');
        
        const resultado = await subirACloudinary(req.file.buffer, publicId);
        const urlVideo = resultado.secure_url;

        // Guardar la URL de Cloudinary en pacientes.json
        const pacientes = leerPacientes();
        if (!pacientes[Number(index)]) {
            return res.status(404).json({ error: 'Paciente no encontrado.' });
        }
        if (!pacientes[Number(index)].videos) {
            pacientes[Number(index)].videos = {};
        }
        pacientes[Number(index)].videos[pista] = urlVideo;
        guardarPacientes(pacientes);

        res.status(201).json({
            mensaje: 'Video subido correctamente a Cloudinary.',
            ruta: urlVideo
        });
    } catch (error) {
        console.error('Error subiendo a Cloudinary:', error);
        res.status(500).json({ error: 'Error al subir el video.' });
    }
});

// Obtener videos → lee las URLs de Cloudinary desde pacientes.json
app.get('/api/pacientes/:index/videos', (req, res) => {
    const pacientes = leerPacientes();
    const paciente = pacientes[Number(req.params.index)];
    if (!paciente) {
        return res.json({ videos: {} });
    }
    res.json({ videos: paciente.videos || {} });
});

// Eliminar video → lo borra de Cloudinary y de pacientes.json
app.delete('/api/pacientes/:index/videos/:pista', async (req, res) => {
    try {
        const { index, pista } = req.params;
       // ✅ DESPUÉS:
        const pacientes = leerPacientes();
        const videoData = pacientes[Number(index)]?.videos?.[pista];
        if (!videoData) {
            return res.status(404).json({ error: 'Video no encontrado.' });
        }
        // Extraer el public_id desde la URL de Cloudinary
        const urlSinExtension = videoData.replace(/\.[^/.]+$/, '');
        const publicId = urlSinExtension.split('/').slice(-2).join('/'); // tesis-music/p12_pi1_...

        await cloudinary.uploader.destroy(publicId, { resource_type: 'video' });

        const pacientes = leerPacientes();
        if (pacientes[Number(index)] && pacientes[Number(index)].videos) {
            delete pacientes[Number(index)].videos[pista];
            guardarPacientes(pacientes);
        }

        res.json({ mensaje: 'Video eliminado.' });
    } catch (error) {
        console.error('Error eliminando de Cloudinary:', error);
        res.status(500).json({ error: 'Error al eliminar el video.' });
    }
});

// ==========================================
// RUTA DE ANÁLISIS
// ==========================================

app.post('/api/pacientes/:index/analizar/:pista', async (req, res) => {
    try {
        const { index, pista } = req.params;

        // Obtener URL del video desde pacientes.json (ahora es URL de Cloudinary)
        const pacientes = leerPacientes();
        const paciente = pacientes[Number(index)];
        if (!paciente || !paciente.videos || !paciente.videos[pista]) {
            return res.status(404).json({ error: 'No se encontró el video de esta pista.' });
        }
        const rutaVideo = paciente.videos[pista]; // URL de Cloudinary

        // Extraer el nombre original desde la URL de Cloudinary
        // Construir el nombre en el formato que espera Python
        // Ej: S12_MD_ISO120_Med01.mp4 | S12_MD_PA+33__22-40_Med01.mp4
        const evaluacion = paciente.evaluaciones_detalladas?.find(
            ev => String(ev.nro_pista) === String(pista)
        );
        
        const mano = evaluacion?.mano_evaluada === 'Derecha' ? 'MD' : 'MI';
        const sujeto = `S${String(Number(index) + 1).padStart(2, '0')}`;
        const medicion = `Med${String(pista).padStart(2, '0')}`;
        
        // Convertir el archivo de audio al código del estímulo
        const archivoAudio = evaluacion?.archivo || '';
        let codigoEstimulo = '';
        
        if (archivoAudio.includes('isocrono')) {
            // Ej: isocronos/metronomo_isocrono120bpm.wav → ISO120
            const bpm = archivoAudio.match(/(\d+)bpm/)?.[1] || '';
            codigoEstimulo = `ISO${bpm}`;
        } else if (archivoAudio.includes('PA')) {
            // Ej: abruptos/PA+33/PA+33__22-40.wav → PA+33__22-40
            const base = archivoAudio.split('/').pop()?.replace('.wav', '') || '';
            codigoEstimulo = base;
        } else if (archivoAudio.includes('PR')) {
            // Ej: rampa/PR+10/PR+10__22-10-30.wav → PR+10__22-10-30
            const base = archivoAudio.split('/').pop()?.replace('.wav', '') || '';
            codigoEstimulo = base;
        }
        
        const nombreArchivo = `${sujeto}_${mano}_${codigoEstimulo}_${medicion}.mp4`;

        const rutaAudioMetronomo = obtenerRutaAudioPaciente(index, pista);
        if (!rutaAudioMetronomo || !fs.existsSync(rutaAudioMetronomo)) {
            return res.status(404).json({ error: 'No se encontró el audio del metrónomo asociado a esta pista.' });
        }

        const outputDir = path.join(analysisOutputsDir, `paciente_${index}`, `pista_${pista}`);

        const response = await fetch('https://backend-tesis-music-docker.onrender.com/analizar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ruta_video: rutaVideo,
                nombre_archivo: nombreArchivo,
                ruta_audio_metronomo: path.relative(path.join(__dirname, 'audios'), rutaAudioMetronomo),
                output_dir: outputDir
            })
        });

        const rawText = await response.text();
        let data = {};

        try {
            data = rawText ? JSON.parse(rawText) : {};
        } catch (parseError) {
            console.error('Respuesta inválida del servidor Python:', rawText);
            return res.status(502).json({
                error: 'Error al analizar el video. Pruebe subiendo un recorte de 20 segundos del video.',
                detalle: rawText
            });
        }

        if (!response.ok) {
            return res.status(response.status).json({
                error: data.message || data.error || 'Error durante el análisis.',
                detalle: data
            });
        }

        res.json(data);
    } catch (error) {
        console.error('Error al contactar con Python:', error);
        res.status(500).json({
            error: 'El servidor de Python no respondió.',
            detalle: error.message
        });
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
    console.log('\n==============================================');
    console.log(`Servidor corriendo en el puerto ${PORT}`);
    console.log('Cloudinary configurado para almacenamiento de videos.');
    console.log('Carpeta de audios activada y lista.');
    console.log('Carpeta de resultados de análisis activada.');
    console.log('==============================================\n');
});
