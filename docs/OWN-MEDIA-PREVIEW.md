# Galería de archivos propios (propuesta aislada)

Abre `public/own-media.html` desde un navegador compatible o desde un servidor de archivos estáticos local. Selecciona únicamente archivos propios o respaldos para los cuales tienes autorización expresa. La página no contiene acceso a cuentas vinculadas, llamadas a WhatsApp, carga a servidores ni recuperación de contenido remoto. Los originales se abren desde los objetos File seleccionados; las miniaturas se generan localmente, con dos tareas concurrentes, y se conservan en memoria durante la sesión, con un máximo de 24 MiB. La copia de seguridad original sigue en manos de su titular.

El navegador puede no admitir algunos codecs y formatos; en ese caso se ofrece abrir el original. El cierre de la página elimina las referencias y la caché de la sesión. No se promete persistencia de navegador tras cerrar la página.

No se incorpora al panel de operadores ni se despliega en producción. La autorización existente de vinculación y el acceso de operador no equivalen a una autorización específica para extender el acceso, recopilar archivos privados adicionales o retener archivos eliminados por terceros. Para integrar una ruta de respaldos propios en producción hace falta un flujo de autorización del titular, revocación y límites de acceso verificables.

Comprobaciones: `node --check public/own-media.js` y `node --test test/own-media-preview.test.js`. No acceden a datos reales.
