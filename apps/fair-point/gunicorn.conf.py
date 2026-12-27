"""How the service runs. Each value can be read as: one process, one request."""

import os

wsgi_app = "fair_point.app:app_from_env()"
bind = f"0.0.0.0:{os.environ.get('PORT', '8080')}"
workers = int(os.environ.get("WEB_CONCURRENCY", "2"))
worker_class = "sync"
# Workers open the data after the fork: OSRM starts threads, which do not survive one.
preload_app = False
timeout = 60
graceful_timeout = 20
# No access log: the caller is one server, so it would hold nothing useful.
accesslog = None
# The control socket is for changing a running server by hand; a container is replaced instead.
control_socket_disable = True
errorlog = "-"
