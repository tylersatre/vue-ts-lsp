---
'vue-ts-lsp': patch
---

Quieter logs once vue-language-server is gone for good. After the proxy gives up restarting vue-language-server it keeps running on vtsls, but it went on sending every `.vue` open, change, save and close to the closed connection and logged a warning for each one. It now stops sending them, says so once at debug level, and keeps tracking the documents as before. A vue-language-server that is only being restarted still gets every notification.

A shutdown that arrives while a vue-language-server restart is waiting on a vtsls restart no longer logs an error: the restart ending with the shutdown is expected, and is logged at debug level. The same applies when the proxy exits because vtsls could not be restarted; that failure is still logged as an error.

Also removes code left unused after the dependent-file diagnostics nudge was dropped: the importer scan and its cache, and the synchronous workspace listing and references scan.
