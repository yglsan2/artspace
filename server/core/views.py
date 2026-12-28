import hashlib
from django.db.models import Q
from rest_framework.decorators import api_view, parser_classes
from rest_framework.parsers import MultiPartParser, JSONParser
from rest_framework.response import Response
from .models import ProfileMirror, Media
from .serializers import ProfileSerializer, MediaSerializer

@api_view(["POST"])
def upsert_profile(request):
    s = ProfileSerializer(data=request.data)
    s.is_valid(raise_exception=True)
    obj, _ = ProfileMirror.objects.update_or_create(handle=s.validated_data["handle"], defaults=s.validated_data)
    return Response(ProfileSerializer(obj).data)

@api_view(["GET"])
def search(request):
    q = request.GET.get("q", "").strip()
    profiles = ProfileMirror.objects.filter(Q(pseudo__icontains=q) | Q(bio__icontains=q) | Q(domaine__icontains=q))[:20] if q else []
    media = Media.objects.filter(Q(title__icontains=q))[:20] if q else []
    return Response({"profiles": ProfileSerializer(profiles, many=True).data, "media": MediaSerializer(media, many=True).data})

@api_view(["GET"])
def lobbies(request):
    return Response({"domaines": list(ProfileMirror.objects.values_list("domaine", flat=True).distinct()), "profiles": ProfileMirror.objects.count(), "media": Media.objects.count()})

@api_view(["POST"])
@parser_classes([MultiPartParser])
def upload_media(request):
    f = request.FILES.get("file")
    if not f:
        return Response({"error": "fichier manquant"}, status=400)
    handle = request.data.get("handle", "")
    uploader = ProfileMirror.objects.filter(handle=handle).first()
    h = hashlib.sha256()
    for chunk in f.chunks():
        h.update(chunk)
    m = Media.objects.create(file=f, sha256=h.hexdigest(), size=f.size, kind=request.data.get("kind", "autre"), title=request.data.get("title", f.name)[:120], uploader=uploader)
    return Response(MediaSerializer(m).data, status=201)

@api_view(["GET"])
def media_list(request):
    return Response(MediaSerializer(Media.objects.order_by("-created")[:50], many=True).data)

@api_view(["POST"])
def support(request):
    from .models import SupportMessage
    from django.core.mail import send_mail
    from django.conf import settings
    m = SupportMessage.objects.create(
        handle=request.data.get("handle", "")[:16],
        email_hash=request.data.get("email_hash"),
        subject=request.data.get("subject", "")[:120],
        message=request.data.get("message", "")[:4000],
    )
    dest = getattr(settings, "SUPPORT_EMAIL", "support@artspace.example")
    try:
        send_mail("[ArtSpace] " + m.subject, m.message + "\n\n— @" + m.handle, dest, [dest], fail_silently=True)
    except Exception:
        pass  # le message est conservé en base même si SMTP n'est pas configuré
    return Response({"ok": True, "id": m.id})

# ---- Le site lui-même est servi par Django ----
from django.shortcuts import render
def home(request):
    return render(request, "index.html")
def charte(request):
    return render(request, "charte.html")

# ---- Miroir persistant du fil (quand le serveur est éveillé) ----
@api_view(["GET", "POST"])
def feed(request):
    from .models import PostMirror, CommentMirror
    from .serializers import PostMirrorSerializer, CommentMirrorSerializer
    if request.method == "POST":
        data = request.data
        import uuid as _uuid
        p = PostMirror.objects.create(id=_uuid.UUID(data["id"]), handle=data.get("handle", "")[:16], title=data.get("title", "")[:120], type=data.get("type", "texte")[:20], desc=data.get("desc", "")[:2000], media_url=data.get("mediaUrl") or None, ts=int(data.get("ts", 0)))
        return Response(PostMirrorSerializer(p).data, status=201)
    posts = PostMirror.objects.order_by("-ts")[:100]
    return Response({"posts": PostMirrorSerializer(posts, many=True).data,
                     "comments": CommentMirrorSerializer(CommentMirror.objects.select_related("post").order_by("ts")[:500], many=True).data})

@api_view(["POST"])
def feed_comment(request, post_id):
    from .models import PostMirror, CommentMirror
    from .serializers import CommentMirrorSerializer
    import uuid as _uuid
    try:
        post = PostMirror.objects.get(id=post_id)
    except Exception:
        return Response({"error": "post inconnu"}, status=404)
    c = CommentMirror.objects.create(post=post, handle=request.data.get("handle", "")[:16], text=request.data.get("text", "")[:500], ts=int(request.data.get("ts", 0)))
    return Response(CommentMirrorSerializer(c).data, status=201)
