"""Find faces in a stretch of a video so on-screen text can stay off them.

usage: python3 faces.py VIDEO START SECONDS [SAMPLES]
prints JSON: {"w": width, "h": height, "faces": [[x, y, w, h], ...]} in the video's own pixels.
Uses OpenCV's YuNet face model (face_detection_yunet_2023mar.onnx from opencv_zoo, MIT licence) next to
this script, plus the bundled Haar profile cascades for side faces; prints no faces if OpenCV is missing.
"""
import json
import sys


def main():
    path, start, secs = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    samples = int(sys.argv[4]) if len(sys.argv) > 4 else 4
    try:
        import cv2
    except Exception:
        print(json.dumps({"w": 0, "h": 0, "faces": [], "note": "opencv missing"}))
        return
    cap = cv2.VideoCapture(path)
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    import os
    base = cv2.data.haarcascades
    frontal = cv2.CascadeClassifier(base + "haarcascade_frontalface_default.xml")
    profile = cv2.CascadeClassifier(base + "haarcascade_profileface.xml")
    model = os.path.join(os.path.dirname(os.path.abspath(__file__)), "face_detection_yunet_2023mar.onnx")
    yunet = None
    if os.path.exists(model) and hasattr(cv2, "FaceDetectorYN"):
        yunet = cv2.FaceDetectorYN.create(model, "", (320, 320), 0.6, 0.3, 50)
    faces = []
    for i in range(samples):
        t = start + secs * (i + 0.5) / samples
        cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
        ok, frame = cap.read()
        if not ok:
            continue
        scale = 480.0 / max(frame.shape[:2])
        small = cv2.resize(frame, None, fx=scale, fy=scale) if scale < 1 else frame
        s = scale if scale < 1 else 1.0
        gray = cv2.equalizeHist(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))
        min_size = (max(24, int(gray.shape[1] * 0.07)),) * 2
        found = []
        if yunet is not None:
            yunet.setInputSize((small.shape[1], small.shape[0]))
            _, dets = yunet.detect(small)
            for d in dets if dets is not None else []:
                found.append((int(d[0]), int(d[1]), int(d[2]), int(d[3])))
        else:
            found += list(frontal.detectMultiScale(gray, 1.1, 6, minSize=min_size))
        found += list(profile.detectMultiScale(gray, 1.1, 6, minSize=min_size))
        flipped = cv2.flip(gray, 1)
        for (x, y, fw, fh) in profile.detectMultiScale(flipped, 1.1, 6, minSize=min_size):
            found.append((gray.shape[1] - x - fw, y, fw, fh))
        for (x, y, fw, fh) in found:
            faces.append([int(x / s), int(y / s), int(fw / s), int(fh / s)])
    print(json.dumps({"w": w, "h": h, "faces": faces}))


if __name__ == "__main__":
    main()
