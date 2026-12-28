from django.urls import path
from . import views
urlpatterns = [
    path("profiles/", views.upsert_profile),
    path("search/", views.search),
    path("lobbies/", views.lobbies),
    path("media/", views.upload_media),
    path("media/list/", views.media_list),
    path("support/", views.support),
    path("feed/", views.feed),
    path("feed/<uuid:post_id>/comments/", views.feed_comment),
]
