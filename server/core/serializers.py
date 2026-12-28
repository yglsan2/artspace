from rest_framework import serializers
from .models import ProfileMirror, Media
class ProfileSerializer(serializers.ModelSerializer):
    class Meta:
        model = ProfileMirror
        fields = ["handle", "email_hash", "pseudo", "domaine", "villages", "bio", "pubkey", "last_seen"]
class MediaSerializer(serializers.ModelSerializer):
    url = serializers.SerializerMethodField()
    uploader_handle = serializers.CharField(source="uploader.handle", read_only=True)
    class Meta:
        model = Media
        fields = ["id", "url", "sha256", "size", "kind", "title", "uploader_handle", "created"]
    def get_url(self, obj):
        return obj.file.url
