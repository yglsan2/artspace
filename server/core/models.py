import uuid
from django.db import models
class ProfileMirror(models.Model):
    handle = models.CharField(max_length=16, unique=True)
    email_hash = models.CharField(max_length=64, unique=True, null=True, blank=True)
    pseudo = models.CharField(max_length=40, default="")
    domaine = models.CharField(max_length=20, default="autre")
    villages = models.JSONField(default=list)
    bio = models.CharField(max_length=200, default="")
    pubkey = models.JSONField(default=dict)
    last_seen = models.DateTimeField(auto_now=True)
class Media(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    file = models.FileField(upload_to="media/")
    sha256 = models.CharField(max_length=64, db_index=True)
    size = models.BigIntegerField(default=0)
    kind = models.CharField(max_length=20, default="autre")
    title = models.CharField(max_length=120, default="")
    uploader = models.ForeignKey(ProfileMirror, on_delete=models.CASCADE, null=True)
    created = models.DateTimeField(auto_now_add=True)
    @property
    def url(self):
        return self.file.url
