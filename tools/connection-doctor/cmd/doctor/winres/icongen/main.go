// Command icongen draws the icon of Doctor: a pulse line on the pond colour of
// ChatGoose. Every size is drawn on its own, so small ones stay sharp.
//
//	go run ./cmd/doctor/winres/icongen cmd/doctor/winres
package main

import (
	"fmt"
	"image"
	"image/color"
	"image/png"
	"log"
	"math"
	"os"
	"path/filepath"
)

type pt struct{ x, y float64 }

// The line in a unit square, y down.
var pulse = []pt{{0.13, 0.55}, {0.31, 0.55}, {0.42, 0.25}, {0.57, 0.78}, {0.67, 0.55}, {0.87, 0.55}}

var (
	pond = [3]float64{0x8d, 0xb8, 0xd4}
	ink  = [3]float64{0x1c, 0x1b, 0x17}
)

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: icongen <folder>")
	}
	for _, size := range []int{16, 20, 24, 32, 40, 48, 64, 256} {
		f, err := os.Create(filepath.Join(os.Args[1], fmt.Sprintf("icon%d.png", size)))
		if err != nil {
			log.Fatal(err)
		}
		if err := png.Encode(f, draw(size)); err != nil {
			log.Fatal(err)
		}
		if err := f.Close(); err != nil {
			log.Fatal(err)
		}
	}
}

func draw(size int) image.Image {
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	s := float64(size)
	width := math.Max(0.095, 1.9/s) // never thinner than two pixels
	cover := func(d float64) float64 { return min(max(0.5-d*s, 0), 1) }
	for y := range size {
		for x := range size {
			p := pt{(float64(x) + 0.5) / s, (float64(y) + 0.5) / s}
			body, line := cover(roundedSquare(p, 0.22)), 0.0
			for i := 1; i < len(pulse); i++ {
				line = max(line, cover(segment(p, pulse[i-1], pulse[i])-width/2))
			}
			var c [3]uint8
			for i := range c {
				c[i] = uint8(math.Round(pond[i]*(1-line) + ink[i]*line))
			}
			img.SetNRGBA(x, y, color.NRGBA{c[0], c[1], c[2], uint8(math.Round(body * 255))})
		}
	}
	return img
}

// roundedSquare is the signed distance to the unit square with rounded corners.
func roundedSquare(p pt, r float64) float64 {
	qx, qy := math.Abs(p.x-0.5)-0.5+r, math.Abs(p.y-0.5)-0.5+r
	return math.Hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r
}

func segment(p, a, b pt) float64 {
	vx, vy := b.x-a.x, b.y-a.y
	t := min(max(((p.x-a.x)*vx+(p.y-a.y)*vy)/(vx*vx+vy*vy), 0), 1)
	return math.Hypot(p.x-a.x-t*vx, p.y-a.y-t*vy)
}
