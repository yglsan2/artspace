import uuid
from django.db import models
class ProfileMirror(models.Model):
    handle = models.CharField(max_length=16, unique=True)
    email_hash = models.CharField(max_length=64, unique=True, null=True, blank=True)
    pseudo = models.CharField(max_length=40, default="")
    domaine = models.CharField(max_length=20, default="autre")
    villages = models.JSONField(default=list)
    bio = models.CharField(max_length=200, default="")
    liens = models.JSONField(default=list)
    statut_pro = models.CharField(max_length=30, default="")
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
class SupportMessage(models.Model):
    handle = models.CharField(max_length=16, default="")
    email_hash = models.CharField(max_length=64, null=True, blank=True)
    subject = models.CharField(max_length=120, default="")
    message = models.TextField(default="")
    created = models.DateTimeField(auto_now_add=True)
class PostMirror(models.Model):
    id = models.UUIDField(primary_key=True, editable=False)
    handle = models.CharField(max_length=16, db_index=True)
    title = models.CharField(max_length=120, default="")
    type = models.CharField(max_length=20, default="texte")
    desc = models.TextField(default="")
    media_url = models.URLField(max_length=500, null=True, blank=True)
    ts = models.BigIntegerField(default=0)
    created = models.DateTimeField(auto_now_add=True)
class CommentMirror(models.Model):
    post = models.ForeignKey(PostMirror, on_delete=models.CASCADE, related_name="comments")
    handle = models.CharField(max_length=16, db_index=True)
    text = models.CharField(max_length=500, default="")
    ts = models.BigIntegerField(default=0)
    created = models.DateTimeField(auto_now_add=True)
