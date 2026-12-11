// Registra una consulta/reserva en el mini-CRM (tabla "leads" de Supabase).
// Se llama tanto al pedir una cotizacion por WhatsApp como al iniciar un pago.
// Nunca debe romper el flujo del cliente: si falla, respondemos 200 igual.
// Variables de entorno necesarias en Vercel: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { insertLead } from '../lib/supabase.js';
import { rateLimit } from '../lib/rate-limit.js';
import { sendEmail } from '../lib/notify-email.js';

// Telefonos que ninguna persona real deja: muy cortos, todos el mismo
// digito (1111111111), un digito seguido de ceros (1000000000) o la
// secuencia 123456789.
export function isFakePhone(tel) {
  const d = String(tel).replace(/\D/g, '');
  return d.length < 7 || /^(\d)\1+$/.test(d) || /^\d0+$/.test(d) || d.includes('123456789');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Metodo no permitido' });
  }

  // Mismo espiritu best-effort que el resto del archivo: si alguien floodea
  // este endpoint no le mostramos un error, simplemente dejamos de guardar
  // leads de esa IP por un rato.
  const rl = rateLimit(req, 'log-lead', { max: 30, windowMs: 10 * 60 * 1000 });
  if (!rl.allowed) {
    return res.status(200).json({ ok: false, error: 'rate_limited' });
  }

  const b = req.body || {};

  // Honeypot: campo invisible para usuarios reales que los bots que
  // rellenan formularios completan igual. Si vino lleno, fingimos éxito
  // sin guardar nada, para no delatar el filtro.
  if (b.hp) {
    return res.status(200).json({ ok: true, id: null });
  }

  // Un lead sin nombre ni forma de contacto no sirve para nada (no se
  // puede volver a contactar a esa persona) y es la firma mas comun del
  // spam que le pega directo a este endpoint sin pasar por ningun
  // formulario del sitio. Los formularios reales siempre mandan estos
  // datos, asi que esto nunca deberia filtrar una consulta legitima.
  const nombre = (b.nombre || '').trim();
  const email = (b.email || '').trim();
  const telefono = (b.telefono || '').trim();
  if (!nombre || (!email && !telefono)) {
    return res.status(200).json({ ok: false, error: 'missing_required_fields' });
  }

  // Bots que llenan el formulario de Agencias como una persona (pasan el
  // honeypot y no llegan al rate limit) pero dejan un telefono falso como
  // 1000000000, o envian el formulario en segundos. Igual que el honeypot:
  // fingimos exito sin guardar nada.
  const isAgencia = b.excursion === 'Receptivo & Agencias';
  const tooFast = typeof b.elapsedMs === 'number' && b.elapsedMs < 5000;
  if (isAgencia && (isFakePhone(telefono) || tooFast)) {
    console.warn('log-lead: descartado por anti-bots', { telefono, elapsedMs: b.elapsedMs, excursion: b.excursion });
    return res.status(200).json({ ok: true, id: null });
  }

  try {
    const lead = await insertLead({
      channel: b.channel || 'whatsapp',
      status: 'nuevo',
      excursion_id: b.excursionId || null,
      excursion: b.excursion || null,
      opcion: b.opcion || null,
      fecha: b.fecha || null,
      pasajeros: b.pasajeros || null,
      total: b.total || null,
      nombre: b.nombre || null,
      dni: b.dni || null,
      email: b.email || null,
      telefono: b.telefono || null,
      hospedaje: b.hospedaje || null,
      utm_source: b.utm_source || null,
      utm_medium: b.utm_medium || null,
      utm_campaign: b.utm_campaign || null,
      utm_term: b.utm_term || null,
      utm_content: b.utm_content || null,
      gclid: b.gclid || null,
      fbclid: b.fbclid || null,
      external_reference: b.externalReference || null,
      notes: b.notes || null,
    });

    // Las consultas de agencias (Receptivo) no pasan por WhatsApp como el
    // resto de los leads, asi que ese "aviso instantaneo" no existe para
    // ellas — sin este mail, la unica forma de enterarse seria revisar el
    // mini-CRM a mano.
    // Nota: se identifican por excursion (no por channel) porque la columna
    // "channel" en Supabase solo acepta los valores ya existentes
    // ('whatsapp' / 'mercadopago') — un valor nuevo ahi rompe el insert.
    if (b.excursion === 'Receptivo & Agencias') {
      try {
        const body = [
          '🤝 Nueva consulta de agencia - Vivir Viajes',
          `Agencia/Contacto: ${b.nombre || '-'}`,
          `Email: ${b.email || '-'}`,
          `Tel: ${b.telefono || '-'}`,
          '',
          b.notes || '',
        ].join('\n');
        await sendEmail('Nueva consulta de agencia (Receptivo) - Vivir Viajes', body);
      } catch (err) {
        console.error('Error mandando el mail de consulta de agencia', err);
      }
    }

    return res.status(200).json({ ok: true, id: lead && lead.id });
  } catch (err) {
    console.error('Error guardando lead en Supabase', err);
    // No devolvemos error 500: registrar el lead es best-effort, nunca debe
    // bloquear ni mostrarle un problema al cliente que esta reservando.
    return res.status(200).json({ ok: false, error: String(err.message || err) });
  }
}
