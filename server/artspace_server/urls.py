from django.urls import path, include, re_path
from django.conf import settings
from django.conf.urls.static import static
from django.views.static import serve
from core import views as core_views
urlpatterns = [
    path("", core_views.home, name="home"),
    path("charte.html", core_views.charte, name="charte"),
    path("api/", include("core.urls")),
]
if settings.DEBUG:
    urlpatterns += static(settings.MEDIA_URL, document_root=settings.MEDIA_ROOT)
    # sert le front (css, js, manifest…) depuis la racine du dépôt
    urlpatterns += [
        re_path(r"^(?P<path>(css|js)/.*)$", serve, {"document_root": settings.FRONT_DIR}),
        re_path(r"^(?P<path>manifest\.webmanifest)$", serve, {"document_root": settings.FRONT_DIR}),
    ]
