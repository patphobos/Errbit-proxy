/*jshint node:true, laxcomma:true */

var ErrorParser = function (config, logger, statsdClient) {
     this.config = config;
     this.logger = logger;
     this.statsdClient = statsdClient;

}


ErrorParser.prototype = {
  forwardError: function (err, assembler) {
    that = this;
    var message = err.toString();
    try {
      var fragment = JSON.parse(err);
      var assembled = assembler.reassemble(fragment);
      if (assembled == false) {
        this.logger.log("UDP Fragment successfully stored, waiting for other fragments to arrive");
        return;
      } else {
        this.logger.log("UDP Fragment successfully reassembled, forwarding to Errbit.");
        except = assembled;
      }
    } catch (e) {
       //this wasnt a json, we may continue
      var except = new Array();
      except['data'] = message;
      except['createdat'] = Date.now();
    }

    function sendToErrbit(path, payload, contentType, proto, cb) {
      var httpLib = require(proto === "https" ? "https" : "http");
      if (proto === "https" && !that.config.requirevalidcert) {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
      }

      var postRequest = {
        host: that.config.host,
        path: path,
        port: that.config.port,
        method: "POST",
        headers: {
          "Content-Type": contentType,
          "Content-Length": Buffer.byteLength(payload)
        }
      };

      if (that.config.debug_http) {
        that.logger.log("=== [DEBUG_HTTP] Outgoing request ===", "DEBUG");
        that.logger.log("Host: " + postRequest.host, "DEBUG");
        that.logger.log("Path: " + postRequest.path, "DEBUG");
        that.logger.log("Port: " + postRequest.port, "DEBUG");
        that.logger.log("Headers: " + JSON.stringify(postRequest.headers), "DEBUG");
        that.logger.log("Payload: " + payload, "DEBUG");
        that.logger.log("====================================", "DEBUG");
      }

      var req = httpLib.request(postRequest, function (res) {
        var buffer = "";
        res.on("data", function (chunk) { buffer += chunk; });
        res.on("end", function () {
          if (that.config.debug_http) {
            that.logger.log("=== [DEBUG_HTTP] Response ===", "DEBUG");
            that.logger.log("Status: " + res.statusCode, "DEBUG");
            that.logger.log("Body: " + buffer, "DEBUG");
            that.logger.log("============================", "DEBUG");
          }
          if (typeof cb === "function") cb(res.statusCode, buffer);
        });
      });

      req.on("error", function (e) {
        that.logger.log("Error sending to Errbit: " + e.message, "ERROR");
        if (that.config.debug_http) {
          that.logger.log("=== [DEBUG_HTTP] Error stack ===", "DEBUG");
          that.logger.log(e.stack, "DEBUG");
          that.logger.log("===============================", "DEBUG");
        }
        if (typeof cb === "function") cb(0, e.message);
      });

      req.write(payload);
      req.end();
    }

    var deprecationtime = that.config.deprecationtime;
    if (!(deprecationtime == "disabled" ||
         (Date.now() - except.createdat) / 1000 < deprecationtime)) {
      that.logger.log("exception too old, ignoring.");
      that.statsdClient.increment("errbit.proxy.delivery.ignore");
      return;
    }

    // 4) Détection du format SUR except.data, puis envoi
    var dataStr = (except.data || "").toString();
    var trimmed = dataStr.trim();
    if (!trimmed) {
      this.logger.log("Empty payload after reassembly", "ERROR");
      that.statsdClient.increment("errbit.proxy.delivery.err");
      return;
    }

    var first = trimmed[0];
    if (first === '{') {
      // === Airbrake v3 JSON ===
      var dataJson;
      try {
        dataJson = JSON.parse(trimmed);
      } catch (e) {
        this.logger.log("Invalid JSON in except.data", "ERROR");
        that.statsdClient.increment("errbit.proxy.delivery.err");
        return;
      }

      // valeurs par défaut + surcharge __errbit_proxy ou métadonnées de reassembler
      var project_key = that.config.default_project_key;
      var project_id  = that.config.default_project_id;

      // si le JSON embarque un __errbit_proxy complet
      if (dataJson.__errbit_proxy &&
          dataJson.__errbit_proxy.project_key &&
          dataJson.__errbit_proxy.project_id) {
        project_key = dataJson.__errbit_proxy.project_key;
        project_id  = dataJson.__errbit_proxy.project_id;
      }

      // si le reassembler a fourni des métadonnées (prioritaires)
      if (except.project_key && except.project_id) {
        project_key = except.project_key;
        project_id  = except.project_id;
      }

      // conversion en chaînes pour éviter les erreurs de type
      if (project_id !== undefined && project_id !== null)
        project_id = String(project_id);
      if (project_key !== undefined && project_key !== null)
        project_key = String(project_key);

      // Vérification obligatoire : il faut un couple valide
      if (!project_id || !project_key) {
        this.logger.log(
          "Missing project_id or project_key — please define default_project_id/default_project_key in config.js or provide them in __errbit_proxy",
          "ERROR"
        );
        that.statsdClient.increment("errbit.proxy.delivery.err");
        return;
      }

      this.logger.log(
        "Detected Airbrake v3 JSON, project_id=" + project_id + ", project_key=" + project_key,
        "INFO"
      );

      // supprimer __errbit_proxy avant l'envoi
      if (dataJson.__errbit_proxy) {
        delete dataJson.__errbit_proxy;
      }
      // construction du payload : lisible si debug_http actif
      var payloadV3 = that.config.debug_http
        ? JSON.stringify(dataJson, null, 2)
        : JSON.stringify(dataJson);
      var pathV3 = "/api/v3/projects/" + project_id + "/notices?key=" + project_key;

      sendToErrbit(pathV3, payloadV3, "application/json", that.config.proto, function (status, body) {
        if (status === 200 || status === 201) {
          that.logger.log("exception delivered (v3)");
          that.statsdClient.increment("errbit.proxy.delivery.ok");
        } else {
          that.logger.log("Delivery failed (v3). Errbit said :" + body);
          that.statsdClient.increment("errbit.proxy.delivery.err");
        }
      });

    } else if (first === '<') {
      // === Airbrake v2 XML === (chemin original)
      var pathV2 = "/notifier_api/v" + that.config.apiversion + "/notices";

      if (that.config.debug_http) {
        that.logger.log("=== [DEBUG_HTTP] Outgoing v2 XML request ===", "DEBUG");
        that.logger.log("Path: " + pathV2, "DEBUG");
        that.logger.log("Host: " + that.config.host + ":" + that.config.port, "DEBUG");
        that.logger.log("Protocol: " + that.config.proto, "DEBUG");
        that.logger.log("Headers: {\"Content-Type\":\"text/xml\"}", "DEBUG");
        // affiche seulement les 800 premiers caractères du XML pour ne pas polluer les logs
        const head = dataStr.slice(0, 800).replace(/\n/g, '');
        that.logger.log("Payload head (first 800 chars): " + head, "DEBUG");
        that.logger.log("===========================================", "DEBUG");
      }

      sendToErrbit(pathV2, dataStr, "text/xml", that.config.proto, function (status, body) {
        if (that.config.debug_http) {
          that.logger.log("=== [DEBUG_HTTP] Response (v2) ===", "DEBUG");
          that.logger.log("Status: " + status, "DEBUG");
          that.logger.log("Body: " + body, "DEBUG");
          that.logger.log("===============================", "DEBUG");
        }
        if (status === 200) {
          that.logger.log("exception delivered");
          that.statsdClient.increment("errbit.proxy.delivery.ok");
        } else {
          that.logger.log("Delivery failed. Errbit said :" + body);
          that.statsdClient.increment("errbit.proxy.delivery.err");
        }
      });

    } else {
      this.logger.log("Unknown message format (starts with '" + first + "')", "ERROR");
      that.statsdClient.increment("errbit.proxy.delivery.err");
    }
  }
};

exports.ErrorParser = ErrorParser;
