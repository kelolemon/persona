package assistant

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/proto"
)

func TestControlledRuntimeCanBeTheDefaultAgentProvider(t *testing.T) {
	s, f, _ := modelService(t)
	f.zshrc = map[string][]proto.Launcher{"server": {{Name: "custom-runtime", Source: "custom-runtime", Agent: "custom-runtime", Model: "native-model", PermissionModes: proto.PermissionModeSetOf("default", "plan")}}}
	f.answerNode(assistantwire.DeviceLaunchersModelCheck, func(_ string, _ json.RawMessage) (any, error) {
		return map[string]any{"agent": "custom-runtime"}, nil
	})
	p := purposeOf(t, s, "agent.new")
	if !slices.Contains(p.ProviderIDs, "launcher.custom-runtime") {
		t.Fatalf("controlled runtime missing from Agent providers: %v", p.ProviderIDs)
	}
	r := modelRequest(s, "PATCH", "agent.new", `{"revision":0,"provider":"launcher.custom-runtime","model":"native-model","permission_mode":"plan"}`)
	if r.Code != 200 {
		t.Fatalf("runtime default refused: %d %s", r.Code, r.Body.String())
	}
	params := map[string]any{}
	if err := s.applyModel(context.Background(), "agent.new", params); err != nil {
		t.Fatal(err)
	}
	if params["launcher"] != "custom-runtime" || params["model"] != "native-model" || params["permission_mode"] != "plan" {
		t.Fatalf("omitted execution choice did not use the configured runtime: %+v", params)
	}
}

func TestRuntimeAgentDefaultRejectsUnannouncedControlsAndChangedAgentIdentity(t *testing.T) {
	for _, controlled := range []bool{false, true} {
		t.Run(map[bool]string{false: "no controls", true: "different reported agent"}[controlled], func(t *testing.T) {
			s, f, _ := modelService(t)
			var modes proto.PermissionModeSet
			if controlled {
				modes = proto.PermissionModeSetOf("default", "plan")
			}
			f.zshrc = map[string][]proto.Launcher{"server": {{Name: "custom-runtime", Source: "custom-runtime", Agent: "custom-runtime", PermissionModes: modes}}}
			f.answerNode(assistantwire.DeviceLaunchersModelCheck, func(_ string, _ json.RawMessage) (any, error) {
				return map[string]any{"agent": "different-runtime"}, nil
			})
			r := modelRequest(s, "PATCH", "agent.new", `{"revision":0,"provider":"launcher.custom-runtime","model":"native-model"}`)
			if r.Code == 200 {
				t.Fatalf("unverified execution identity was accepted: %s", r.Body.String())
			}
			if got := purposeOf(t, s, "agent.new").Override.Provider; got != "" {
				t.Fatalf("failed selection changed the default: %s", got)
			}
		})
	}
}
