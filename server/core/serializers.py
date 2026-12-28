from rest_framework import serializers
from .models import ProfileMirror, Media
class ProfileSerializer(serializers.ModelSerializer):
    class Meta:
        model = ProfileMirror
        fields = ["handle", "email_hash", "pseudo", "domaine", "villages", "bio", "liens", "statut_pro", "pubkey", "last_seen"]
        extra_kwargs = {f: {"allow_blank": True, "required": False} for f in ["pseudo", "domaine", "bio", "statut_pro"]}
        extra_kwargs["email_hash"] = {"allow_null": True, "required": False}
class MediaSerializer(serializers.ModelSerializer):
    url = serializers.SerializerMethodField()
    uploader_handle = serializers.CharField(source="uploader.handle", read_only=True)
    class Meta:
        model = Media
        fields = ["id", "url", "sha256", "size", "kind", "title", "uploader_handle", "created"]
    def get_url(self, obj):
        return obj.file.url
class SupportSerializer(serializers.ModelSerializer):
    class Meta:
        from .models import SupportMessage
        model = SupportMessage
        fields = ["handle", "email_hash", "subject", "message", "created"]
class PostMirrorSerializer(serializers.ModelSerializer):
    class Meta:
        from .models import PostMirror
        model = PostMirror
        fields = ["id", "handle", "title", "type", "desc", "media_url", "ts"]
class CommentMirrorSerializer(serializers.ModelSerializer):
    class Meta:
        from .models import CommentMirror
        model = CommentMirror
        fields = ["id", "post", "handle", "text", "ts"]
